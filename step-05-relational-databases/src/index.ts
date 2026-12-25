import type { AuthInfo } from "@modelcontextprotocol/server";
import { McpServer } from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { createAuth } from "./auth-options";
import { consentPage, loginPage } from "./auth-pages";
import {
  findSsoProviderForEmail,
  signSsoContinuation,
  verifySsoContinuation,
} from "./sso";
import { registerNoteResources } from "./resources";
import { registerNoteTools } from "./notes";
import { registerNotesPrompt } from "./prompts";
import { checkDatabase } from "./db";
import {
  RequestIdentityError,
  resolveRequestIdentity,
  type RequestIdentity,
} from "./request-identity";

function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-05",
    version: "1.0.0",
  });

  registerNoteTools(server, () => mcpHandler.notify.resourcesChanged());
  registerNoteResources(server);
  registerNotesPrompt(server);

  return server;
}

const mcpHandler = createMcpHandler(createServer);

function bearerToken(request: Request): string {
  const header = request.headers.get("authorization") ?? "";
  return /^Bearer\s+(.+)$/i.exec(header)?.[1] ?? "";
}

function stringClaim(claims: Record<string, unknown>, name: string): string | undefined {
  const value = claims[name];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function authInfoFromVerifiedClaims(
  request: Request,
  claims: Record<string, unknown>,
  identity: RequestIdentity,
): AuthInfo {
  const clientId = stringClaim(claims, "azp") ?? stringClaim(claims, "client_id");
  const expiresAt = typeof claims.exp === "number" ? claims.exp : undefined;
  const scopeClaim = claims.scope;
  const scopes = typeof scopeClaim === "string"
    ? scopeClaim.split(/\s+/).filter((scope) => scope.length > 0)
    : [];

  if (!clientId) throw new RequestIdentityError("The verified access token is missing a client claim.");

  return {
    token: bearerToken(request),
    clientId,
    scopes,
    expiresAt,
    extra: {
      accessTokenClaims: claims,
      identity,
    },
  };
}

function jsonRpcError(status: number, message: string): Response {
  return new Response(JSON.stringify({
    jsonrpc: "2.0",
    error: { code: -32000, message },
    id: null,
  }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function jsonResponse(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });
}

async function handleHealth(env: Env): Promise<Response> {
  try {
    const database = await checkDatabase(env.DATABASE_URL);
    return jsonResponse(200, { ok: true, database });
  } catch (error) {
    console.error(
      "Neon Postgres health check failed:",
      error instanceof Error ? error.message : String(error),
    );
    return jsonResponse(503, { ok: false, error: "database_unavailable" });
  }
}

function setCookieValues(headers: Headers): string[] {
  const maybeGetSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof maybeGetSetCookie === "function") {
    return maybeGetSetCookie.call(headers);
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

function appendSetCookies(target: Headers, source: Headers): void {
  for (const cookie of setCookieValues(source)) target.append("set-cookie", cookie);
}

function cookieHeaderFromSetCookies(headers: Headers): string | null {
  const values = setCookieValues(headers).map((cookie) => cookie.split(";", 1)[0]?.trim() ?? "");
  const nonEmpty = values.filter((value) => value.length > 0);
  return nonEmpty.length > 0 ? nonEmpty.join("; ") : null;
}

async function guardSsoProviderRegistration(request: Request): Promise<Response | null> {
  if (request.method !== "POST") return null;
  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    return jsonResponse(400, { error: "invalid_request", message: "Expected a JSON body." });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse(400, { error: "invalid_request", message: "Expected a JSON body." });
  }
  const organizationId = (body as Record<string, unknown>).organizationId;
  if (typeof organizationId !== "string" || organizationId.trim().length === 0) {
    return jsonResponse(400, {
      error: "organization_required",
      message: "SSO providers must be registered for a company organization.",
    });
  }
  return null;
}

async function handleSsoStart(request: Request, env: Env): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(400, { error: "invalid_request", message: "Expected a JSON body." });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse(400, { error: "invalid_request", message: "Expected a JSON body." });
  }

  const record = body as Record<string, unknown>;
  const email = typeof record.email === "string" ? record.email.trim() : "";
  const oauthQuery = typeof record.oauth_query === "string" ? record.oauth_query : "";
  if (!email) {
    return jsonResponse(400, { error: "invalid_request", message: "Enter your work email." });
  }

  const lookup = await findSsoProviderForEmail(env.AUTH_DB, email);
  if (lookup.kind === "not_found") {
    return jsonResponse(404, {
      error: "sso_provider_not_found",
      message: "No verified company SSO provider is configured for that email domain.",
    });
  }
  if (lookup.kind === "ambiguous") {
    return jsonResponse(409, {
      error: "sso_provider_ambiguous",
      message: "More than one company SSO provider matches that email domain.",
    });
  }

  const origin = new URL(env.BETTER_AUTH_URL).origin;
  const state = await signSsoContinuation(env.BETTER_AUTH_SECRET, {
    organizationId: lookup.provider.organizationId,
    providerId: lookup.provider.providerId,
    oauthQuery,
    expiresAt: Math.floor(Date.now() / 1000) + 600,
  });
  const callbackURL = `${origin}/sso/complete?state=${encodeURIComponent(state)}`;
  const errorCallbackURL = `${origin}/login?error=sso_failed`;

  // Let Better Auth create its OAuth state cookie and authorization URL.
  const auth = createAuth(env);
  return auth.handler(new Request(`${origin}/api/auth/sign-in/sso`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      origin,
    },
    body: JSON.stringify({
      providerId: lookup.provider.providerId,
      callbackURL,
      errorCallbackURL,
    }),
  }));
}

async function handleSsoComplete(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const state = url.searchParams.get("state") ?? "";
  const continuation = await verifySsoContinuation(env.BETTER_AUTH_SECRET, state);
  if (!continuation) {
    return jsonResponse(400, {
      error: "invalid_sso_state",
      message: "Invalid or expired SSO continuation.",
    });
  }

  const cookie = request.headers.get("cookie") ?? "";
  if (!cookie) {
    return jsonResponse(401, { error: "unauthorized", message: "Sign-in session is missing." });
  }

  const origin = new URL(env.BETTER_AUTH_URL).origin;
  const auth = createAuth(env);
  const setActiveResponse = await auth.handler(new Request(`${origin}/api/auth/organization/set-active`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      cookie,
      origin,
    },
    body: JSON.stringify({ organizationId: continuation.organizationId }),
  }));

  if (!setActiveResponse.ok) {
    return setActiveResponse;
  }

  if (!continuation.oauthQuery) {
    const headers = new Headers({
      "content-type": "application/json",
      "cache-control": "no-store",
    });
    appendSetCookies(headers, setActiveResponse.headers);
    return new Response(JSON.stringify({
      ok: true,
      organizationId: continuation.organizationId,
    }), { status: 200, headers });
  }

  const continueCookie = cookieHeaderFromSetCookies(setActiveResponse.headers) ?? cookie;
  const continueResponse = await auth.handler(new Request(`${origin}/api/auth/oauth2/continue`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      cookie: continueCookie,
      origin,
    },
    body: JSON.stringify({
      selected: true,
      oauth_query: continuation.oauthQuery,
    }),
  }));
  const continueText = await continueResponse.text();
  const headers = new Headers({ "cache-control": "no-store" });
  appendSetCookies(headers, setActiveResponse.headers);
  appendSetCookies(headers, continueResponse.headers);

  if (!continueResponse.ok) {
    headers.set("content-type", continueResponse.headers.get("content-type") ?? "application/json");
    return new Response(continueText, { status: continueResponse.status, headers });
  }

  let continueData: Record<string, unknown> = {};
  try {
    continueData = JSON.parse(continueText) as Record<string, unknown>;
  } catch {
    continueData = {};
  }
  const redirectUrl = typeof continueData.url === "string" ? continueData.url : "";
  if (!redirectUrl) {
    return jsonResponse(502, {
      error: "oauth_continue_failed",
      message: "The OAuth flow did not return a redirect URL.",
    });
  }

  headers.set("location", redirectUrl);
  return new Response(null, { status: 302, headers });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return handleHealth(env);
    }

    if (request.method === "GET" && url.pathname === "/login") {
      return loginPage(request);
    }

    if (request.method === "GET" && url.pathname === "/consent") {
      return consentPage(request);
    }

    if (request.method === "POST" && url.pathname === "/sso/start") {
      return handleSsoStart(request, env);
    }

    if (request.method === "GET" && url.pathname === "/sso/complete") {
      return handleSsoComplete(request, env);
    }

    if (url.pathname === "/api/auth/sso/register") {
      const blocked = await guardSsoProviderRegistration(request);
      if (blocked) return blocked;
    }

    if (url.pathname === "/api/auth" || url.pathname.startsWith("/api/auth/") || url.pathname.startsWith("/.well-known/")) {
      return createAuth(env).handler(request);
    }

    if (url.pathname === "/mcp") {
      const protectedMcp = requireMcpAuth(
        createAuth(env),
        async (protectedRequest, accessTokenClaims) => {
          const claims = accessTokenClaims as Record<string, unknown>;
          try {
            const identity = await resolveRequestIdentity(claims, env.AUTH_DB);
            return await mcpHandler.fetch(protectedRequest, {
              authInfo: authInfoFromVerifiedClaims(protectedRequest, claims, identity),
            });
          } catch (error) {
            if (error instanceof RequestIdentityError) {
              return jsonRpcError(403, error.message);
            }
            throw error;
          }
        },
        {
          resource: env.MCP_RESOURCE_URL,
          issuer: env.BETTER_AUTH_URL,
        },
      );
      return protectedMcp(request);
    }

    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
