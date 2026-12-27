import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAuth } from "../src/auth-options";
import { createTestAccessToken } from "./helpers/auth";

const protocolMetadata = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": {
    name: "learn-mcp-step-05-token-tests",
    version: "1.0.0",
  },
  "io.modelcontextprotocol/clientCapabilities": {},
};

async function toolsListWithAuthorization(
  authorization: string,
  origin?: string,
): Promise<Response> {
  const headers = new Headers({
    accept: "application/json, text/event-stream",
    authorization,
    "content-type": "application/json",
    host: "learn-mcp-step-05.workers.dev",
    "mcp-method": "tools/list",
    "mcp-protocol-version": "2026-07-28",
  });
  if (origin) headers.set("origin", origin);

  return SELF.fetch(new Request("https://learn-mcp-step-05.workers.dev/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: protocolMetadata,
      },
    }),
  }));
}

function decodePayload(token: string): Record<string, unknown> {
  const part = token.split(".")[1] ?? "";
  const base64 = part.replaceAll("-", "+").replaceAll("_", "/");
  const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
  return JSON.parse(atob(padded)) as Record<string, unknown>;
}

async function signFixture(payload: Record<string, unknown>): Promise<string> {
  const auth = createAuth(env);
  const { token } = await auth.api.signJWT({ body: { payload } });
  return token;
}

function tamperSignature(token: string): string {
  const [header, payload, signature] = token.split(".");
  if (!header || !payload || !signature) throw new Error("Expected a three-part JWT.");
  const replacement = signature[0] === "A" ? "B" : "A";
  return `${header}.${payload}.${replacement}${signature.slice(1)}`;
}

async function expectInvalidToken(response: Response, description: string): Promise<void> {
  const body = await response.text();

  expect(response.status, body).toBe(401);
  expect(response.headers.get("content-type")).toContain("application/json");
  expect(body).not.toContain('"tools"');
  expect(body).not.toContain("describe_schema");

  const challenge = response.headers.get("www-authenticate") ?? "";
  expect(challenge).toMatch(/^Bearer /);
  expect(challenge).toContain('error="invalid_token"');
  expect(challenge).toContain(`error_description="${description}"`);
  expect(challenge).toContain(
    'resource_metadata="http://localhost:8787/.well-known/oauth-protected-resource/mcp"',
  );
  expect(response.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");

  const parsed = JSON.parse(body) as {
    jsonrpc?: string;
    id?: unknown;
    error?: { code?: number; message?: string };
  };
  expect(parsed.jsonrpc).toBe("2.0");
  expect(parsed.id).toBeNull();
  expect(parsed.error?.code).toBe(-32000);
  expect(parsed.error?.message).toBe(description);
}

describe("Step 05 real MCP access token", () => {
  it("accepts a resource-bound token issued by Better Auth", async () => {
    const { accessToken, clientId, orgId, userId } = await createTestAccessToken();

    expect(accessToken.split(".")).toHaveLength(3);
    expect(clientId.length).toBeGreaterThan(0);
    expect(orgId.length).toBeGreaterThan(0);
    expect(userId.length).toBeGreaterThan(0);

    const response = await toolsListWithAuthorization(`Bearer ${accessToken}`);
    const body = await response.text();
    expect(response.status, body).toBe(200);
    expect(body).toContain('"tools"');
    expect(body).toContain('"describe_schema"');
  });

  it("accepts a baseline fixture signed with the server's JWT key", async () => {
    const { accessToken } = await createTestAccessToken();
    const fixture = await signFixture(decodePayload(accessToken));

    const response = await toolsListWithAuthorization(`Bearer ${fixture}`);
    const body = await response.text();
    expect(response.status, body).toBe(200);
    expect(body).toContain('"describe_schema"');
  });

  it("rejects a token with a tampered signature", async () => {
    const { accessToken } = await createTestAccessToken();

    const response = await toolsListWithAuthorization(`Bearer ${tamperSignature(accessToken)}`);
    await expectInvalidToken(response, "invalid access token");
  });

  it("rejects a token minted for a different audience", async () => {
    const { accessToken } = await createTestAccessToken();
    const claims = { ...decodePayload(accessToken), aud: "http://localhost:8787/other-mcp" };

    const response = await toolsListWithAuthorization(`Bearer ${await signFixture(claims)}`);
    await expectInvalidToken(response, "invalid access token");
  });

  it("rejects a token minted by a different issuer", async () => {
    const { accessToken } = await createTestAccessToken();
    const claims = { ...decodePayload(accessToken), iss: "https://issuer.example" };

    const response = await toolsListWithAuthorization(`Bearer ${await signFixture(claims)}`);
    await expectInvalidToken(response, "invalid access token");
  });

  it("rejects an expired token", async () => {
    const { accessToken } = await createTestAccessToken();
    const nowSeconds = Math.floor(Date.now() / 1_000);
    const claims = { ...decodePayload(accessToken), iat: nowSeconds - 1_200, exp: nowSeconds - 600 };

    const response = await toolsListWithAuthorization(`Bearer ${await signFixture(claims)}`);
    await expectInvalidToken(response, "token expired");
  });

  it("rejects a token missing the required azp claim", async () => {
    const { accessToken } = await createTestAccessToken();
    const { azp: _azp, ...claimsWithoutAzp } = decodePayload(accessToken);

    const response = await toolsListWithAuthorization(`Bearer ${await signFixture(claimsWithoutAzp)}`);
    await expectInvalidToken(response, "invalid access token");
  });

  it("rejects a non-Bearer authorization scheme", async () => {
    const { accessToken } = await createTestAccessToken();

    const response = await toolsListWithAuthorization(`Basic ${accessToken}`);
    await expectInvalidToken(response, "authorization scheme must be Bearer or DPoP");
  });

  it("does not serve the JWT plugin's session token endpoint", async () => {
    const response = await SELF.fetch(new Request("http://localhost:8787/api/auth/token", {
      method: "GET",
      headers: { accept: "application/json", origin: "http://localhost:8787" },
    }));

    expect(response.status).toBe(404);
    expect(await response.text()).toBe("Not Found");
  });
});
