import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { z } from "zod";
import { describe, expect, it } from "vitest";

const unauthorizedBodySchema = z.object({
  jsonrpc: z.literal("2.0"),
  error: z.object({
    code: z.literal(-32000),
    message: z.string().min(1),
  }),
  id: z.null(),
});

const protocolMetadata = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": {
    name: "learn-mcp-step-05-unauthenticated-tests",
    version: "1.0.0",
  },
  "io.modelcontextprotocol/clientCapabilities": {},
};

/**
 * Mirrors @better-auth/oauth-provider's resolveResourceMetadataUrl:
 * origin + /.well-known/oauth-protected-resource + resource pathname.
 */
function expectedProtectedResourceMetadataUrl(resourceUrl: string): string {
  const url = new URL(resourceUrl);
  const pathname = url.pathname.endsWith("/") ? url.pathname.slice(0, -1) : url.pathname;
  return `${url.origin}/.well-known/oauth-protected-resource${pathname}${url.search}`;
}

async function postMcpWithoutToken(
  id: number,
  method: string,
  params: Record<string, unknown>,
): Promise<Response> {
  const headers = new Headers({
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
    host: "learn-mcp-step-05.workers.dev",
  });

  if (typeof params.name === "string") {
    headers.set("mcp-name", params.name);
  } else if (typeof params.uri === "string") {
    headers.set("mcp-name", params.uri);
  }

  return SELF.fetch(
    new Request("https://learn-mcp-step-05.workers.dev/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params: {
          ...params,
          _meta: protocolMetadata,
        },
      }),
    }),
  );
}

describe("unauthenticated /mcp requests", () => {
  it.each([
    {
      name: "tools/list",
      id: 1,
      method: "tools/list",
      params: {},
    },
    {
      name: "tools/call describe_schema",
      id: 2,
      method: "tools/call",
      params: { name: "describe_schema", arguments: {} },
    },
    {
      name: "tools/call answer_business_question",
      id: 3,
      method: "tools/call",
      params: { name: "answer_business_question", arguments: { question: "monthly_revenue" } },
    },
    {
      name: "tools/call compare_designs",
      id: 4,
      method: "tools/call",
      params: { name: "compare_designs", arguments: { question: "top_products" } },
    },
  ])("returns a real OAuth challenge for $name", async ({ id, method, params }) => {
    const response = await postMcpWithoutToken(id, method, params);
    const bodyText = await response.text();

    expect(response.status, bodyText).toBe(401);
    expect(response.headers.get("content-type")).toContain("application/json");

    const parsedBody = unauthorizedBodySchema.parse(JSON.parse(bodyText));
    expect(parsedBody.jsonrpc).toBe("2.0");
    expect(parsedBody.id).toBeNull();
    expect(bodyText).not.toContain('"tools"');
    expect(bodyText).not.toContain('"contents"');
    expect(bodyText).not.toContain('"messages"');

    const challenge = response.headers.get("www-authenticate");
    expect(challenge, "WWW-Authenticate header is required").toBeTruthy();
    expect(challenge).toMatch(/^Bearer /u);
    expect(challenge).toContain(
      `resource_metadata="${expectedProtectedResourceMetadataUrl(env.MCP_RESOURCE_URL)}"`,
    );
    expect(challenge).not.toContain('error="invalid_token"');

    expect(response.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
  });
});
