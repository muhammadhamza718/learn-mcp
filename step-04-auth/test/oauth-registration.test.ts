import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createOAuthClient, signUp } from "./helpers/auth";

const BASE_URL = "http://localhost:8787";
const MCP_RESOURCE_URL = `${BASE_URL}/mcp`;

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function pkceChallenge(): Promise<string> {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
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

describe("OAuth redirect URI and registration hardening", () => {
  it("refuses dynamic client registration even when the caller is signed in", async () => {
    const { cookie } = await signUp();

    const response = await SELF.fetch(new Request(`${BASE_URL}/api/auth/oauth2/register`, {
      method: "POST",
      headers: jsonHeaders(cookie),
      body: JSON.stringify({
        client_name: "dynamic-registration-attempt",
        redirect_uris: ["http://localhost:8787/oauth/callback"],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    }));
    const bodyText = await response.text();
    const body = JSON.parse(bodyText) as Record<string, unknown>;

    expect(response.status, bodyText).toBe(403);
    expect(body.error).toBe("access_denied");
    expect(body.error_description).toBe("Client registration is disabled");
    expect(body).not.toHaveProperty("client_id");
  });

  it("refuses client creation without a session", async () => {
    const response = await SELF.fetch(new Request(`${BASE_URL}/api/auth/oauth2/create-client`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        client_name: "unauthenticated-client",
        redirect_uris: ["http://localhost:8787/oauth/callback"],
        token_endpoint_auth_method: "none",
      }),
    }));
    const bodyText = await response.text();
    const body = JSON.parse(bodyText) as Record<string, unknown>;

    expect(response.status, bodyText).toBe(401);
    expect(body.code).toBe("UNAUTHORIZED");
    expect(body).not.toHaveProperty("client_id");
  });

  it("does not redirect to an unregistered redirect URI and shows the server error page", async () => {
    const { cookie } = await signUp();
    const clientId = await createOAuthClient(cookie);
    const registeredRedirectUri = `${BASE_URL}/oauth/callback`;
    const unregisteredRedirectUri = `${BASE_URL}/oauth/other-callback`;

    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: unregisteredRedirectUri,
      scope: "openid profile email offline_access",
      state: crypto.randomUUID(),
      code_challenge: await pkceChallenge(),
      code_challenge_method: "S256",
      resource: MCP_RESOURCE_URL,
    });

    const response = await SELF.fetch(new Request(
      `${BASE_URL}/api/auth/oauth2/authorize?${query}`,
      {
        method: "GET",
        headers: jsonHeaders(cookie),
        redirect: "manual",
      },
    ));
    const bodyText = await response.text();
    let redirectUrl = response.headers.get("location");
    if (!redirectUrl) {
      redirectUrl = JSON.parse(bodyText).url as string | undefined;
    }
    if (!redirectUrl) throw new Error(`Authorization did not produce a redirect URL: ${bodyText}`);

    const errorUrl = new URL(redirectUrl, BASE_URL);
    expect(response.status, bodyText).toBeLessThan(400);
    expect(redirectUrl).not.toBe(registeredRedirectUri);
    expect(errorUrl.origin).toBe(BASE_URL);
    expect(errorUrl.pathname).toBe("/api/auth/error");
    expect(errorUrl.searchParams.get("error")).toBe("invalid_redirect");
    expect(errorUrl.searchParams.get("error_description")).toBe("invalid redirect uri");
    expect(errorUrl.searchParams.get("code")).toBeNull();
    expect(redirectUrl.startsWith(unregisteredRedirectUri)).toBe(false);
  });
});
