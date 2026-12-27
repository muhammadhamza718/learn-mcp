import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const protocolMetadata = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": {
    name: "learn-mcp-step-01-tests",
    version: "1.0.0",
  },
  "io.modelcontextprotocol/clientCapabilities": {},
};

async function postMcp(
  id: number,
  method: string,
  params: Record<string, unknown> = {},
  origin?: string,
): Promise<Response> {
  const headers = new Headers({
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
    host: "learn-mcp-step-01.workers.dev",
  });
  if (method === "tools/call" && typeof params.name === "string") {
    headers.set("mcp-name", params.name);
  }
  if (origin !== undefined) headers.set("origin", origin);

  return SELF.fetch(
    new Request("https://learn-mcp-step-01.workers.dev/mcp", {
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

async function readResult(response: Response): Promise<Record<string, unknown>> {
  const body = await response.text();
  const payload = response.headers.get("content-type")?.includes("text/event-stream")
    ? body
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice("data:".length).trim())
        .at(-1)
    : body;

  if (!payload) {
    throw new Error(`The MCP response did not contain a JSON result (${response.status}): ${body}`);
  }

  const decoded: unknown = JSON.parse(payload);
  if (typeof decoded !== "object" || decoded === null || !("result" in decoded)) {
    throw new Error(`The MCP response did not contain a result object (${response.status}): ${body}`);
  }

  const result = decoded.result;
  if (typeof result !== "object" || result === null) {
    throw new Error("The MCP response result was not an object.");
  }

  return result as Record<string, unknown>;
}

describe("Stockroom Hello World MCP server", () => {
  it("lists exactly the two Step 01 tools", async () => {
    const response = await postMcp(1, "tools/list");
    expect(response.status, await response.clone().text()).toBe(200);

    const result = await readResult(response);
    const tools = result.tools as Array<{ name: string }>;
    expect(tools.map((tool) => tool.name)).toEqual(["greet", "get_time"]);
  });

  it("returns a greeting in text and structured content", async () => {
    const response = await postMcp(2, "tools/call", {
      name: "greet",
      arguments: { name: "  Hamza  " },
    });

    const result = await readResult(response);
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ message: "Hello, Hamza!" });
    expect(result.content).toEqual([{ type: "text", text: "Hello, Hamza!" }]);
  });

  it("rejects a blank name with a recoverable tool error", async () => {
    const response = await postMcp(3, "tools/call", {
      name: "greet",
      arguments: { name: "   " },
    });

    const result = await readResult(response);
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: "text", text: "Please provide a non-blank name." },
    ]);
  });

  it("rejects names longer than the documented limit", async () => {
    const response = await postMcp(8, "tools/call", {
      name: "greet",
      arguments: { name: "A".repeat(81) },
    });

    const result = await readResult(response);
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      expect.objectContaining({ type: "text" }),
    ]);
  });

  it("returns UTC when no time zone is given", async () => {
    const response = await postMcp(4, "tools/call", {
      name: "get_time",
      arguments: {},
    });

    const result = await readResult(response);
    const structured = result.structuredContent as {
      isoTimestampUtc: string;
      timezone: string;
      localTime: string;
    };
    expect(result.isError).toBeUndefined();
    expect(structured.timezone).toBe("UTC");
    expect(Number.isNaN(Date.parse(structured.isoTimestampUtc))).toBe(false);
    expect(structured.localTime.length).toBeGreaterThan(0);
  });

  it("accepts an IANA time zone and reports invalid zones clearly", async () => {
    const validResponse = await postMcp(5, "tools/call", {
      name: "get_time",
      arguments: { timezone: "Asia/Karachi" },
    });
    const validResult = await readResult(validResponse);
    expect(validResult.structuredContent).toMatchObject({ timezone: "Asia/Karachi" });

    const invalidResponse = await postMcp(6, "tools/call", {
      name: "get_time",
      arguments: { timezone: "Not/A_Timezone" },
    });
    const invalidResult = await readResult(invalidResponse);
    expect(invalidResult.isError).toBe(true);
    expect(invalidResult.content).toEqual([
      {
        type: "text",
        text: "Invalid IANA time zone: Not/A_Timezone. Try a value such as UTC or Asia/Karachi.",
      },
    ]);
  });

  it("keeps greeting results isolated across 20 concurrent calls", async () => {
    const names = Array.from({ length: 20 }, (_, index) => `Learner ${index + 1}`);
    const results = await Promise.all(
      names.map(async (name, index) => {
        const response = await postMcp(100 + index, "tools/call", {
          name: "greet",
          arguments: { name },
        });
        expect(response.status).toBe(200);
        return readResult(response);
      }),
    );

    expect(
      results.map((result) => (result.structuredContent as { message: string }).message),
    ).toEqual(names.map((name) => `Hello, ${name}!`));
  });

  it("rejects an untrusted browser origin", async () => {
    const response = await postMcp(7, "tools/list", {}, "https://attacker.example");
    expect(response.status).toBe(403);
  });
});
