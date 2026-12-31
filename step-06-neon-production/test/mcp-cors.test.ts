import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTestAccessToken } from "./helpers/auth";

const MCP_URL = "https://learn-mcp-step-06.workers.dev/mcp";
const ALLOWED_ORIGIN = "https://learn-mcp-step-06.workers.dev";
const UNLISTED_ORIGIN = "https://attacker.example";

const protocolMetadata = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": {
    name: "learn-mcp-step-06-cors-tests",
    version: "1.0.0",
  },
  "io.modelcontextprotocol/clientCapabilities": {},
};

function toolsListRequest(origin: string, accessToken?: string): Request {
  const headers = new Headers({
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    host: "learn-mcp-step-06.workers.dev",
    origin,
    "mcp-method": "tools/list",
    "mcp-protocol-version": "2026-07-28",
  });
  if (accessToken) headers.set("authorization", `Bearer ${accessToken}`);

  return new Request(MCP_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: { _meta: protocolMetadata },
    }),
  });
}

describe("MCP CORS and Origin handling", () => {
  it("keeps wildcard CORS on authenticated responses without allowing credentials", async () => {
    const { accessToken } = await createTestAccessToken();

    const response = await SELF.fetch(toolsListRequest(ALLOWED_ORIGIN, accessToken));
    const body = await response.text();

    expect(response.status, body).toBe(200);
    expect(body).toContain('"tools"');
    expect(body).toContain('"describe_schema"');
    expect(body).not.toContain('"list_notes"');
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("access-control-allow-credentials")).toBeNull();
    expect(response.headers.get("access-control-allow-headers")).toContain("Authorization");
    expect(response.headers.get("access-control-allow-methods")).toContain("POST");
    expect(response.headers.get("access-control-expose-headers")).toContain("mcp-session-id");
  });

  it("rejects an authenticated request from an unlisted browser Origin", async () => {
    const { accessToken } = await createTestAccessToken();

    const response = await SELF.fetch(toolsListRequest(UNLISTED_ORIGIN, accessToken));
    const body = await response.text();
    const parsed = JSON.parse(body) as {
      jsonrpc?: string;
      id?: unknown;
      error?: { code?: number; message?: string };
    };

    expect(response.status, body).toBe(403);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(parsed.jsonrpc).toBe("2.0");
    expect(parsed.id).toBeNull();
    expect(parsed.error?.code).toBe(-32000);
    expect(parsed.error?.message).toBe("Invalid Origin: attacker.example");
    expect(body).not.toContain('"tools"');
    expect(body).not.toContain("describe_schema");
    expect(response.headers.get("access-control-allow-credentials")).toBeNull();
  });

  it("returns the 401 OAuth challenge for an unauthenticated request with an allowed Origin", async () => {
    const response = await SELF.fetch(toolsListRequest(ALLOWED_ORIGIN));
    const body = await response.text();

    expect(response.status, body).toBe(401);
    expect(response.headers.get("www-authenticate")).toMatch(/^Bearer /);
    expect(response.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
    expect(response.headers.get("access-control-allow-credentials")).toBeNull();
    expect(body).not.toContain('"tools"');
    expect(body).not.toContain("describe_schema");
  });

  it("answers an authenticated preflight from an allowed Origin with CORS headers", async () => {
    const { accessToken } = await createTestAccessToken();

    const response = await SELF.fetch(new Request(MCP_URL, {
      method: "OPTIONS",
      headers: {
        authorization: `Bearer ${accessToken}`,
        host: "learn-mcp-step-06.workers.dev",
        origin: ALLOWED_ORIGIN,
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization, content-type, mcp-method, mcp-protocol-version",
      },
    }));

    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("access-control-allow-credentials")).toBeNull();
    expect(response.headers.get("access-control-allow-methods")).toContain("POST");
    expect(response.headers.get("access-control-allow-methods")).toContain("OPTIONS");
    expect(response.headers.get("access-control-allow-headers")).toContain("Authorization");
  });

  it("keeps an unauthenticated browser preflight behind the auth gate", async () => {
    const response = await SELF.fetch(new Request(MCP_URL, {
      method: "OPTIONS",
      headers: {
        host: "learn-mcp-step-06.workers.dev",
        origin: ALLOWED_ORIGIN,
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization, content-type",
      },
    }));

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toMatch(/^Bearer /);
    expect(response.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    expect(response.headers.get("access-control-allow-credentials")).toBeNull();
  });
});
