import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import {
  findSsoProviderForEmail,
  signSsoContinuation,
  ssoTrustedOriginsForRequest,
} from "../src/sso";
import { createOAuthClient, signUp } from "./helpers/auth";

const BASE_URL = "http://localhost:8787";
const MCP_RESOURCE_URL = `${BASE_URL}/mcp`;
const REDIRECT_URI = `${BASE_URL}/oauth/callback`;

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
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

async function organizationIdForUser(userId: string): Promise<string> {
  const row = await env.AUTH_DB
    .prepare("SELECT organizationId FROM member WHERE userId = ? LIMIT 1")
    .bind(userId)
    .first<{ organizationId?: unknown }>();
  if (typeof row?.organizationId !== "string") throw new Error("No organization found for user.");
  return row.organizationId;
}

async function addMember(organizationId: string, userId: string, role: string): Promise<void> {
  await env.AUTH_DB
    .prepare(
      "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(crypto.randomUUID(), organizationId, userId, role, new Date().toISOString())
    .run();
}

function registrationBody(organizationId: string, overrides: Record<string, unknown> = {}) {
  return {
    providerId: `sso-${crypto.randomUUID()}`,
    issuer: "https://idp.example.test",
    domain: "example.test",
    organizationId,
    oidcConfig: {
      clientId: "step-04-sso-client",
      clientSecret: "step-04-sso-secret",
      discoveryEndpoint: "https://idp.example.test/.well-known/openid-configuration",
    },
    ...overrides,
  };
}

describe("SSO provider registration permissions", () => {
  it("requires an organization on every registration request", async () => {
    const { cookie } = await signUp();
    const body = registrationBody("");
    delete (body as { organizationId?: string }).organizationId;

    const response = await SELF.fetch(new Request(`${BASE_URL}/api/auth/sso/register`, {
      method: "POST",
      headers: jsonHeaders(cookie),
      body: JSON.stringify(body),
    }));
    const data = await response.json() as Record<string, unknown>;

    expect(response.status).toBe(400);
    expect(data.error).toBe("organization_required");
  });

  it("lets a company owner/admin register a provider and starts it unverified", async () => {
    const { cookie, user } = await signUp();
    const organizationId = await organizationIdForUser(user.id);
    const body = registrationBody(organizationId);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const requested = input instanceof Request ? input.url : String(input);
      if (!requested.startsWith("https://idp.example.test/.well-known/openid-configuration")) {
        throw new Error(`Unexpected outbound fetch: ${requested}`);
      }
      return new Response(JSON.stringify({
        issuer: "https://idp.example.test",
        authorization_endpoint: "https://idp.example.test/authorize",
        token_endpoint: "https://idp.example.test/token",
        jwks_uri: "https://idp.example.test/jwks",
        userinfo_endpoint: "https://idp.example.test/userinfo",
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic"],
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    try {
      const response = await SELF.fetch(new Request(`${BASE_URL}/api/auth/sso/register`, {
        method: "POST",
        headers: jsonHeaders(cookie),
        body: JSON.stringify(body),
      }));
      const text = await response.text();

      expect(response.status, text).toBe(200);
      const data = JSON.parse(text) as Record<string, unknown>;
      expect(data.domainVerified).toBe(false);
      expect(typeof data.domainVerificationToken).toBe("string");
      expect(typeof data.redirectURI).toBe("string");
      expect(fetchSpy).toHaveBeenCalled();

      const stored = await env.AUTH_DB
        .prepare("SELECT organizationId, domainVerified FROM ssoProvider WHERE providerId = ?")
        .bind(body.providerId)
        .first<{ organizationId?: unknown; domainVerified?: unknown }>();
      expect(stored?.organizationId).toBe(organizationId);
      expect(stored?.domainVerified).toBe(0);

      const directSignIn = await SELF.fetch(new Request(`${BASE_URL}/api/auth/sign-in/sso`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({
          providerId: body.providerId,
          callbackURL: `${BASE_URL}/sso/complete`,
        }),
      }));
      const directSignInText = await directSignIn.text();
      expect([401, 403], directSignInText).toContain(directSignIn.status);
      expect(directSignInText).toContain("not been verified");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("refuses a regular member registering a provider for their company", async () => {
    const owner = await signUp();
    const member = await signUp();
    const organizationId = await organizationIdForUser(owner.user.id);
    await addMember(organizationId, member.user.id, "member");

    const response = await SELF.fetch(new Request(`${BASE_URL}/api/auth/sso/register`, {
      method: "POST",
      headers: jsonHeaders(member.cookie),
      body: JSON.stringify(registrationBody(organizationId)),
    }));
    const text = await response.text();

    expect(response.status, text).toBe(403);
  });

  it("refuses an admin of a different company registering a provider", async () => {
    const owner = await signUp();
    const otherAdmin = await signUp();
    const organizationId = await organizationIdForUser(owner.user.id);

    const response = await SELF.fetch(new Request(`${BASE_URL}/api/auth/sso/register`, {
      method: "POST",
      headers: jsonHeaders(otherAdmin.cookie),
      body: JSON.stringify(registrationBody(organizationId)),
    }));
    const text = await response.text();

    expect(response.status, text).toBe(400);
    expect(text).toContain("not a member of the organization");
  });
});

describe("SSO provider lookup and origin allowlist", () => {
  it("finds only verified providers by email domain and ignores unverified ones", async () => {
    const { user } = await signUp();
    const organizationId = await organizationIdForUser(user.id);
    const verifiedProviderId = `sso-${crypto.randomUUID()}`;
    const unverifiedProviderId = `sso-${crypto.randomUUID()}`;
    const domainSuffix = `${crypto.randomUUID().slice(0, 8)}.example.test`;

    await env.AUTH_DB
      .prepare(
        "INSERT INTO ssoProvider (id, issuer, oidcConfig, userId, providerId, organizationId, domain, domainVerified) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        crypto.randomUUID(),
        "https://idp.example.test",
        "{}",
        user.id,
        verifiedProviderId,
        organizationId,
        domainSuffix,
        1,
      )
      .run();
    await env.AUTH_DB
      .prepare(
        "INSERT INTO ssoProvider (id, issuer, oidcConfig, userId, providerId, organizationId, domain, domainVerified) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        crypto.randomUUID(),
        "https://idp.example.test",
        "{}",
        user.id,
        unverifiedProviderId,
        organizationId,
        `unverified-${domainSuffix}`,
        0,
      )
      .run();

    const found = await findSsoProviderForEmail(env.AUTH_DB, `staff@${domainSuffix}`);
    expect(found).toEqual({
      kind: "found",
      provider: { providerId: verifiedProviderId, organizationId, domain: domainSuffix },
    });

    const ignored = await findSsoProviderForEmail(
      env.AUTH_DB,
      `staff@unverified-${domainSuffix}`,
    );
    expect(ignored.kind).toBe("not_found");
  });

  it("exposes allowlisted IdP origins only on SSO routes", () => {
    const allowlist = "https://idp.example.com, http://localhost:9000";
    const ssoRequest = new Request(`${BASE_URL}/api/auth/sign-in/sso`, { method: "POST" });
    const otherRequest = new Request(`${BASE_URL}/api/auth/sign-in/email`, { method: "POST" });

    expect(ssoTrustedOriginsForRequest(BASE_URL, allowlist, ssoRequest)).toEqual([
      BASE_URL,
      "https://idp.example.com",
      "http://localhost:9000",
    ]);
    expect(ssoTrustedOriginsForRequest(BASE_URL, allowlist, otherRequest)).toEqual([BASE_URL]);
  });

  it("rejects SSO start when no verified provider matches the domain", async () => {
    const response = await SELF.fetch(new Request(`${BASE_URL}/sso/start`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ email: `nobody@${crypto.randomUUID()}.example.test`, oauth_query: "" }),
    }));
    const data = await response.json() as Record<string, unknown>;

    expect(response.status).toBe(404);
    expect(data.error).toBe("sso_provider_not_found");
  });
});

describe("SSO continuation completion", () => {
  it("rejects tampered or expired continuation state", async () => {
    const { cookie } = await signUp();
    const response = await SELF.fetch(new Request(`${BASE_URL}/sso/complete?state=not-valid`, {
      method: "GET",
      headers: { cookie },
      redirect: "manual",
    }));
    const data = await response.json() as Record<string, unknown>;

    expect(response.status).toBe(400);
    expect(data.error).toBe("invalid_sso_state");
  });

  it("requires a signed continuation before changing active organization", async () => {
    const { user } = await signUp();
    const organizationId = await organizationIdForUser(user.id);
    const validState = await signSsoContinuation(env.BETTER_AUTH_SECRET, {
      organizationId,
      providerId: "provider-id",
      oauthQuery: "",
      expiresAt: Math.floor(Date.now() / 1000) + 600,
    });
    const [payload, signature] = validState.split(".");
    const tamperedPayload = `${payload?.slice(0, -1)}${payload?.endsWith("A") ? "B" : "A"}`;
    const tampered = `${tamperedPayload}.${signature}`;

    const response = await SELF.fetch(new Request(`${BASE_URL}/sso/complete?state=${tampered}`, {
      method: "GET",
      headers: { cookie: "better-auth.session_token=invalid" },
      redirect: "manual",
    }));
    const data = await response.json() as Record<string, unknown>;

    expect(response.status).toBe(400);
    expect(data.error).toBe("invalid_sso_state");
  });

  it("sets the provider company active for a member and refuses a non-member", async () => {
    const companyOwner = await signUp();
    const organizationId = await organizationIdForUser(companyOwner.user.id);
    const member = await signUp();
    await addMember(organizationId, member.user.id, "member");

    const stateForMember = await signSsoContinuation(env.BETTER_AUTH_SECRET, {
      organizationId,
      providerId: "provider-id",
      oauthQuery: "",
      expiresAt: Math.floor(Date.now() / 1000) + 600,
    });
    const memberResponse = await SELF.fetch(
      new Request(`${BASE_URL}/sso/complete?state=${encodeURIComponent(stateForMember)}`, {
        method: "GET",
        headers: { cookie: member.cookie },
        redirect: "manual",
      }),
    );
    const memberData = await memberResponse.json() as Record<string, unknown>;
    expect(memberResponse.status).toBe(200);
    expect(memberData.organizationId).toBe(organizationId);

    const active = await env.AUTH_DB
      .prepare("SELECT activeOrganizationId FROM session WHERE userId = ? ORDER BY createdAt DESC LIMIT 1")
      .bind(member.user.id)
      .first<{ activeOrganizationId?: unknown }>();
    expect(active?.activeOrganizationId).toBe(organizationId);

    const outsider = await signUp();
    const stateForOutsider = await signSsoContinuation(env.BETTER_AUTH_SECRET, {
      organizationId,
      providerId: "provider-id",
      oauthQuery: "",
      expiresAt: Math.floor(Date.now() / 1000) + 600,
    });
    const outsiderResponse = await SELF.fetch(
      new Request(`${BASE_URL}/sso/complete?state=${encodeURIComponent(stateForOutsider)}`, {
        method: "GET",
        headers: { cookie: outsider.cookie },
        redirect: "manual",
      }),
    );
    expect(outsiderResponse.status).toBe(403);
  });

  it("completes SSO with a signed OAuth continuation and keeps the company active", async () => {
    const owner = await signUp();
    const organizationId = await organizationIdForUser(owner.user.id);
    const staff = await signUp();
    await addMember(organizationId, staff.user.id, "member");
    const clientId = await createOAuthClient(staff.cookie);

    const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    const authorizeQuery = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      scope: "openid profile email offline_access",
      state: crypto.randomUUID(),
      code_challenge: base64Url(new Uint8Array(digest)),
      code_challenge_method: "S256",
      resource: MCP_RESOURCE_URL,
    });

    // Start unauthenticated so the OAuth provider redirects to the login page
    // with a signed oauth_query, as it does for a real client connection.
    const authorizeResponse = await SELF.fetch(
      new Request(`${BASE_URL}/api/auth/oauth2/authorize?${authorizeQuery}`, {
        method: "GET",
        headers: { accept: "application/json", origin: BASE_URL },
        redirect: "manual",
      }),
    );
    const authorizeText = await authorizeResponse.text();
    let loginLocation = authorizeResponse.headers.get("location");
    if (!loginLocation) {
      const body = JSON.parse(authorizeText) as { url?: unknown };
      if (typeof body.url === "string") loginLocation = body.url;
    }
    if (!loginLocation) {
      throw new Error(`Authorize did not redirect to login (${authorizeResponse.status}): ${authorizeText}`);
    }
    const loginUrl = new URL(loginLocation, BASE_URL);
    expect(loginUrl.pathname).toBe("/login");
    const oauthQuery = loginUrl.searchParams.toString();
    expect(oauthQuery).toContain("sig=");

    const state = await signSsoContinuation(env.BETTER_AUTH_SECRET, {
      organizationId,
      providerId: "provider-id",
      oauthQuery,
      expiresAt: Math.floor(Date.now() / 1000) + 600,
    });
    const completeResponse = await SELF.fetch(
      new Request(`${BASE_URL}/sso/complete?state=${encodeURIComponent(state)}`, {
        method: "GET",
        headers: { cookie: staff.cookie },
        redirect: "manual",
      }),
    );
    const completeText = await completeResponse.text();
    expect(completeResponse.status, completeText).toBe(302);
    const redirectLocation = completeResponse.headers.get("location") ?? "";
    expect(redirectLocation.startsWith(REDIRECT_URI)).toBe(true);
    expect(new URL(redirectLocation).searchParams.get("code")).toBeTruthy();

    const active = await env.AUTH_DB
      .prepare("SELECT activeOrganizationId FROM session WHERE userId = ? ORDER BY createdAt DESC LIMIT 1")
      .bind(staff.user.id)
      .first<{ activeOrganizationId?: unknown }>();
    expect(active?.activeOrganizationId).toBe(organizationId);
  });

  it("shows the company SSO entry on the login page", async () => {
    const response = await SELF.fetch(new Request(`${BASE_URL}/login`));
    expect(await response.text()).toContain("Sign in with company SSO");
  });
});
