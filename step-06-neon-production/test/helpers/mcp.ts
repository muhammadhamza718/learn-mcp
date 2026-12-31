import { SELF } from "cloudflare:test";
import { expect } from "vitest";
import { z } from "zod";

const protocolMetadata = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": {
    name: "learn-mcp-step-06-tests",
    version: "1.0.0",
  },
  "io.modelcontextprotocol/clientCapabilities": {},
};

const textContentSchema = z.object({
  type: z.literal("text"),
  text: z.string(),
}).passthrough();

export const toolResultSchema = z.object({
  content: z.array(textContentSchema).optional(),
  structuredContent: z.unknown().optional(),
  isError: z.boolean().optional(),
}).passthrough();

export type ToolResult = z.infer<typeof toolResultSchema>;

const envelopeSchema = z.object({ result: z.unknown() }).passthrough();

export async function postMcp(
  accessToken: string,
  id: number,
  method: string,
  params: Record<string, unknown> = {},
  origin?: string,
): Promise<Response> {
  const headers = new Headers({
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${accessToken}`,
    "content-type": "application/json",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
    host: "learn-mcp-step-06.workers.dev",
  });
  if (method === "tools/call" && typeof params.name === "string") {
    headers.set("mcp-name", params.name);
  }
  if (origin !== undefined) headers.set("origin", origin);

  return SELF.fetch(
    new Request("https://learn-mcp-step-06.workers.dev/mcp", {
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

export async function readMcpResult(response: Response): Promise<unknown> {
  const body = await response.text();
  const payload = response.headers.get("content-type")?.includes("text/event-stream")
    ? body
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice("data:".length).trim())
        .at(-1)
    : body;

  if (!payload) {
    throw new Error(`The MCP response did not contain a JSON result (${response.status}).`);
  }

  const decoded: unknown = JSON.parse(payload);
  return envelopeSchema.parse(decoded).result;
}

export async function readToolResult(response: Response): Promise<ToolResult> {
  return toolResultSchema.parse(await readMcpResult(response));
}

export async function callTool(
  accessToken: string,
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const response = await postMcp(accessToken, id, "tools/call", { name, arguments: args });
  expect(response.status, await response.clone().text()).toBe(200);
  return readToolResult(response);
}

export function textOf(result: ToolResult): string {
  return result.content?.map((content) => content.text).join("\n") ?? "";
}
