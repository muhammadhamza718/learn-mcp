import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTestAccessToken } from "./helpers/auth";

const protocolMetadata = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": {
    name: "learn-mcp-step-04-tenant-tests",
    version: "1.0.0",
  },
  "io.modelcontextprotocol/clientCapabilities": {},
};

const envelopeSchema = {
  parse: (value: unknown) => {
    const decoded = value as { jsonrpc?: string; id?: unknown; result?: unknown };
    if (!decoded || typeof decoded !== "object" || decoded.jsonrpc !== "2.0") {
      throw new Error("Invalid MCP response envelope.");
    }
    return decoded;
  },
};

async function mcpCallWithToken(
  accessToken: string,
  id: number,
  method: string,
  params: Record<string, unknown> = {},
): Promise<Response> {
  const headers = new Headers({
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${accessToken}`,
    "content-type": "application/json",
    host: "learn-mcp-step-04.workers.dev",
    "mcp-method": method,
    "mcp-protocol-version": "2026-07-28",
  });
  if (method === "tools/call" && typeof params.name === "string") {
    headers.set("mcp-name", params.name);
  }

  return SELF.fetch(new Request("https://learn-mcp-step-04.workers.dev/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: { ...params, _meta: protocolMetadata },
    }),
  }));
}

function extractJsonBody(body: string): string {
  const dataLines = body
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim());
  if (dataLines.length > 0) return dataLines.at(-1) ?? body;
  return body;
}

async function readToolResult(response: Response): Promise<{
  isError?: boolean;
  content?: Array<{ type: string; text: string }>;
  structuredContent?: unknown;
}> {
  const body = await response.text();
  expect(response.status, body).toBe(200);
  const payload = extractJsonBody(body);
  const envelope = envelopeSchema.parse(JSON.parse(payload));
  return envelope.result as {
    isError?: boolean;
    content?: Array<{ type: string; text: string }>;
    structuredContent?: unknown;
  };
}

async function callToolWithToken(
  accessToken: string,
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<{
  isError?: boolean;
  content?: Array<{ type: string; text: string }>;
  structuredContent?: unknown;
}> {
  const response = await mcpCallWithToken(accessToken, id, "tools/call", {
    name,
    arguments: args,
  });
  return readToolResult(response);
}

function textOf(result: { content?: Array<{ type: string; text: string }> }): string {
  return result.content?.map((content) => content.text).join("\n") ?? "";
}

describe("Step 04 tenant-scoped notes", () => {
  it("prevents one user from reading another user's note", async () => {
    const userA = await createTestAccessToken();
    const created = await callToolWithToken(userA.accessToken, 1, "create_note", {
      text: "Private note from user A",
    });
    const noteId = (created.structuredContent as { note: { id: string } }).note.id;

    const userB = await createTestAccessToken();
    const fetched = await callToolWithToken(userB.accessToken, 2, "get_note", { noteId });

    expect(fetched.isError).toBe(true);
    expect(textOf(fetched).toLowerCase()).toContain("no note with id");
  });

  it("prevents one user from listing another user's notes", async () => {
    const userA = await createTestAccessToken();
    await callToolWithToken(userA.accessToken, 10, "create_note", { text: "User A note one" });
    await callToolWithToken(userA.accessToken, 11, "create_note", { text: "User A note two" });

    const userB = await createTestAccessToken();
    const listed = await callToolWithToken(userB.accessToken, 12, "list_notes", { limit: 10 });

    expect(listed.isError).toBeUndefined();
    const notes = (listed.structuredContent as { notes: unknown[] }).notes;
    expect(notes).toEqual([]);
  });

  it("denies a member the admin list_company_members tool", async () => {
    const admin = await createTestAccessToken();
    const orgId = admin.orgId;

    const member = await createTestAccessToken({
      activeOrgId: orgId,
      membershipRole: "member",
    });

    const listed = await callToolWithToken(member.accessToken, 20, "list_company_members", {});

    expect(listed.isError).toBe(true);
    expect(textOf(listed).toLowerCase()).toContain("only company admins");
    expect(textOf(listed).toLowerCase()).toContain("member");
  });

  it("allows an admin to list company members", async () => {
    const admin = await createTestAccessToken();

    const listed = await callToolWithToken(admin.accessToken, 30, "list_company_members", {});

    expect(listed.isError).toBeUndefined();
    const members = (listed.structuredContent as {
      members: Array<{ userId: string; role: string }>;
    }).members;
    expect(members.some((m) => m.userId === admin.userId && m.role === "admin")).toBe(true);
  });
});
