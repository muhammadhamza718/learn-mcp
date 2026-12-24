import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";

const BASE_URL = "http://localhost:8787";
const REDIRECT_URI = `${BASE_URL}/oauth/callback`;
const MCP_RESOURCE_URL = `${BASE_URL}/mcp`;

export interface TestAccessToken {
  accessToken: string;
  clientId: string;
  orgId: string;
  userId: string;
}

export interface CreateTokenOptions {
  /** Use this company ID as the token's org_id instead of the user's personal org. */
  activeOrgId?: string;
  /** When activeOrgId is set, also insert a membership row with this role. */
  membershipRole?: string;
}

interface SignedUpUser {
  id: string;
  email: string;
}

function jsonHeaders(cookie?: string): Headers {
  const headers = new Headers({
    accept: "application/json",
    "content-type": "application/json",
    origin: BASE_URL,
  });
  if (cookie) headers.set("cookie", cookie);
  return headers;
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Better Auth request failed (${response.status}): ${text}`);
  }
  return JSON.parse(text) as Record<string, unknown>;
}

async function readJsonArray(response: Response): Promise<Record<string, unknown>[]> {
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Better Auth request failed (${response.status}): ${text}`);
  }
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new Error("Better Auth response was not an array.");
  return parsed as Record<string, unknown>[];
}

function cookieValue(response: Response): string {
  const cookie = response.headers.get("set-cookie");
  if (!cookie) throw new Error("Better Auth did not set a session cookie.");
  return cookie.split(";", 1)[0] ?? "";
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Better Auth response did not contain ${name}.`);
  }
  return value;
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function createPkcePair(): Promise<{ challenge: string; verifier: string }> {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return {
    challenge: base64Url(new Uint8Array(digest)),
    verifier,
  };
}

export async function signUp(): Promise<{ cookie: string; user: SignedUpUser }> {
  const suffix = crypto.randomUUID();
  const response = await SELF.fetch(new Request(`${BASE_URL}/api/auth/sign-up/email`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({
      name: "Step 04 Test User",
      email: `step04-${suffix}@example.test`,
      password: "step-04-test-password",
    }),
  }));

  const body = await readJson(response);
  const user = body.user as Record<string, unknown> | undefined;
  return {
    cookie: cookieValue(response),
    user: {
      id: requireString(user?.id, "a user id"),
      email: requireString(user?.email, "a user email"),
    },
  };
}

async function listOrganizations(cookie: string): Promise<Record<string, unknown>[]> {
  const response = await SELF.fetch(new Request(`${BASE_URL}/api/auth/organization/list`, {
    method: "GET",
    headers: jsonHeaders(cookie),
  }));
  return readJsonArray(response);
}

async function setActiveOrganization(cookie: string, orgId: string): Promise<void> {
  const response = await SELF.fetch(new Request(`${BASE_URL}/api/auth/organization/set-active`, {
    method: "POST",
    headers: jsonHeaders(cookie),
    body: JSON.stringify({ organizationId: orgId }),
  }));
  await readJson(response);
}

export async function createOAuthClient(cookie: string): Promise<string> {
  const response = await SELF.fetch(new Request(`${BASE_URL}/api/auth/oauth2/create-client`, {
    method: "POST",
    headers: jsonHeaders(cookie),
    body: JSON.stringify({
      redirect_uris: [REDIRECT_URI],
      client_name: "step-04-token-test",
      token_endpoint_auth_method: "none",
      application_type: "native",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    }),
  }));

  const body = await readJson(response);
  const clientId = requireString(body.client_id, "a client id");

  // Managed client creation already links the MCP resource but cannot set
  // skipConsent over HTTP, so the fixture sets it directly for the test client.
  await env.AUTH_DB
    .prepare("UPDATE oauthClient SET skipConsent = 1 WHERE clientId = ?")
    .bind(clientId)
    .run();

  return clientId;
}

async function exchangeCode(clientId: string, code: string, verifier: string): Promise<string> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    redirect_uri: REDIRECT_URI,
    code_verifier: verifier,
    resource: MCP_RESOURCE_URL,
  });

  const response = await SELF.fetch(new Request(`${BASE_URL}/api/auth/oauth2/token`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
      origin: BASE_URL,
    },
    body,
  }));

  const payload = await readJson(response);
  return requireString(payload.access_token, "an access token");
}

/** Mints a real resource-bound Better Auth access token for local MCP tests. */
export async function createTestAccessToken(
  options?: CreateTokenOptions,
): Promise<TestAccessToken> {
  const { cookie, user } = await signUp();

  let orgId: string;
  if (options?.activeOrgId) {
    orgId = options.activeOrgId;
    if (options.membershipRole) {
      await env.AUTH_DB
        .prepare(
          "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(crypto.randomUUID(), orgId, user.id, options.membershipRole, new Date().toISOString())
        .run();
    }
  } else {
    const organizations = await listOrganizations(cookie);
    orgId = requireString(organizations[0]?.id, "a personal organization id");
  }

  await setActiveOrganization(cookie, orgId);
  const clientId = await createOAuthClient(cookie);
  const pkce = await createPkcePair();

  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: "openid profile email offline_access",
    state: crypto.randomUUID(),
    code_challenge: pkce.challenge,
    code_challenge_method: "S256",
    resource: MCP_RESOURCE_URL,
  });

  const authorizeResponse = await SELF.fetch(new Request(`${BASE_URL}/api/auth/oauth2/authorize?${query}`, {
    method: "GET",
    headers: jsonHeaders(cookie),
    redirect: "manual",
  }));

  const authorizeBody = await authorizeResponse.text();
  const location = authorizeResponse.headers.get("location")
    ?? (JSON.parse(authorizeBody) as { url?: unknown }).url;
  if (typeof location !== "string" || location.length === 0) {
    throw new Error(`OAuth authorize did not redirect (${authorizeResponse.status}): ${authorizeBody}`);
  }
  const code = requireString(
    new URL(location, BASE_URL).searchParams.get("code"),
    "an authorization code",
  );

  const accessToken = await exchangeCode(clientId, code, pkce.verifier);
  return { accessToken, clientId, orgId, userId: user.id };
}
