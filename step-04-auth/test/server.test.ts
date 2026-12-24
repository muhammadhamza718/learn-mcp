import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { z } from "zod";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestAccessToken } from "./helpers/auth";

const protocolMetadata = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": {
    name: "learn-mcp-step-04-tests",
    version: "1.0.0",
  },
  "io.modelcontextprotocol/clientCapabilities": {},
};

function jwtClaims(token: string): Record<string, unknown> {
  const part = token.split(".")[1];
  let base64 = part.replace(/-/g, "+").replace(/_/g, "/");
  while (base64.length % 4) base64 += "=";
  return JSON.parse(atob(base64));
}

const textContentSchema = z.object({
  type: z.literal("text"),
  text: z.string(),
}).passthrough();

const toolResultSchema = z.object({
  content: z.array(textContentSchema).optional(),
  structuredContent: z.unknown().optional(),
  isError: z.boolean().optional(),
}).passthrough();

const envelopeSchema = z.object({ result: z.unknown() }).passthrough();

const toolDefinitionSchema = z.object({
  name: z.string(),
  description: z.string(),
  annotations: z.object({
    readOnlyHint: z.boolean().optional(),
    destructiveHint: z.boolean().optional(),
  }).passthrough().optional(),
}).passthrough();

const listNotesOutputSchema = z.object({
  notes: z.array(z.object({
    id: z.uuid(),
    preview: z.string(),
    createdAt: z.iso.datetime(),
  })),
  nextCursor: z.string().nullable(),
  hasMore: z.boolean(),
});

const noteOutputSchema = z.object({
  note: z.object({
    id: z.uuid(),
    text: z.string(),
    createdAt: z.iso.datetime(),
  }),
});

let accessToken = "";

async function postMcp(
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
    host: "learn-mcp-step-04.workers.dev",
  });
  if (method === "tools/call" && typeof params.name === "string") {
    headers.set("mcp-name", params.name);
  }
  if (method === "prompts/get" && typeof params.name === "string") {
    headers.set("mcp-name", params.name);
  }
  if (method === "resources/read" && typeof params.uri === "string") {
    headers.set("mcp-name", params.uri);
  }
  if (origin !== undefined) headers.set("origin", origin);

  return SELF.fetch(
    new Request("https://learn-mcp-step-04.workers.dev/mcp", {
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

async function readResult(response: Response): Promise<z.infer<typeof toolResultSchema>> {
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
  const envelope = envelopeSchema.parse(decoded);
  return toolResultSchema.parse(envelope.result);
}

function textOf(result: z.infer<typeof toolResultSchema>): string {
  return result.content?.map((content) => content.text).join("\n") ?? "";
}

async function callTool(
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<z.infer<typeof toolResultSchema>> {
  const response = await postMcp(id, "tools/call", { name, arguments: args });
  expect(response.status, await response.clone().text()).toBe(200);
  return readResult(response);
}

describe("Stockroom Step 04 notes server", () => {
  beforeAll(async () => {
    accessToken = (await createTestAccessToken()).accessToken;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("lists the four clearly named tools with safe annotations", async () => {
    const response = await postMcp(1, "tools/list");
    expect(response.status, await response.clone().text()).toBe(200);

    const result = await readResult(response);
    const listedTools = z.array(toolDefinitionSchema).parse(result.tools);
    expect(listedTools.map((tool) => tool.name)).toEqual([
      "list_notes",
      "get_note",
      "create_note",
      "delete_note",
      "list_company_members",
    ]);
    expect(listedTools.every((tool) => tool.description.trim().length > 0)).toBe(true);
    expect(listedTools.find((tool) => tool.name === "list_notes")?.annotations?.readOnlyHint).toBe(true);
    expect(listedTools.find((tool) => tool.name === "get_note")?.annotations?.readOnlyHint).toBe(true);
    expect(listedTools.find((tool) => tool.name === "create_note")?.annotations?.readOnlyHint).toBe(false);
    expect(listedTools.find((tool) => tool.name === "delete_note")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });

    const listTool = listedTools.find((tool) => tool.name === "list_notes");
    const outputSchema = z.object({
      properties: z.record(z.string(), z.unknown()),
    }).passthrough().parse(listTool?.outputSchema);
    const nextCursorSchema = z.object({
      anyOf: z.array(z.object({
        type: z.enum(["string", "null"]),
      }).passthrough()),
    }).passthrough().parse(outputSchema.properties.nextCursor);
    expect(nextCursorSchema.anyOf.map((branch) => branch.type)).toEqual(["string", "null"]);
  });

  it("creates, lists, reads, and deletes a note", async () => {
    const created = await callTool(2, "create_note", {
      text: "  Called Ali at Karachi Foods; wants a price list on Friday.  ",
    });
    const createdOutput = noteOutputSchema.parse(created.structuredContent);
    const note = createdOutput.note;

    expect(created.isError).toBeUndefined();
    expect(note.text).toBe("Called Ali at Karachi Foods; wants a price list on Friday.");
    expect(textOf(created)).toContain(note.id);

    const listed = await callTool(3, "list_notes", { limit: 10 });
    const listOutput = listNotesOutputSchema.parse(listed.structuredContent);
    expect(listed.isError).toBeUndefined();
    expect(listOutput.notes).toContainEqual({
      id: note.id,
      preview: note.text,
      createdAt: note.createdAt,
    });
    expect(textOf(listed)).toContain(note.id);
    expect(textOf(listed)).toContain(JSON.stringify(note.text));

    const fetched = await callTool(4, "get_note", { noteId: note.id });
    expect(noteOutputSchema.parse(fetched.structuredContent)).toEqual({ note });
    expect(textOf(fetched)).toContain("untrusted data");
    expect(textOf(fetched)).toContain(JSON.stringify(note.text));

    const deleted = await callTool(5, "delete_note", { noteId: note.id });
    expect(deleted.structuredContent).toEqual({ noteId: note.id, deleted: true });

    const missing = await callTool(6, "get_note", { noteId: note.id });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain("use list_notes");
  });

  it("rejects blank and oversized note text with actionable validation errors", async () => {
    const blank = await callTool(7, "create_note", { text: "   " });
    expect(blank.isError).toBe(true);
    expect(textOf(blank).toLowerCase()).toContain("text");

    const oversized = await callTool(8, "create_note", { text: "A".repeat(2_001) });
    expect(oversized.isError).toBe(true);
    expect(textOf(oversized)).toContain("2000");
  });

  it("rejects invalid note IDs before accessing storage", async () => {
    const result = await callTool(9, "get_note", { noteId: "not-a-uuid" });
    expect(result.isError).toBe(true);
    expect(textOf(result).toLowerCase()).toContain("uuid");
  });

  it("returns an honest error for a malformed stored record without exposing its contents", async () => {
    const noteId = crypto.randomUUID();
    const claims = jwtClaims(accessToken);
    const orgId = claims.org_id as string;
    const userId = claims.sub as string;
    const key = `org:${orgId}:user:${userId}:note:${noteId}`;
    const privatePayload = "synthetic secret marker that must not be returned";
    await env.NOTES.put(key, privatePayload);

    try {
      const result = await callTool(10, "get_note", { noteId });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("could not be read");
      expect(textOf(result)).not.toContain(privatePayload);
      expect(textOf(result)).toContain("reference ID");
    } finally {
      await env.NOTES.delete(key);
    }
  });

  it("does not expose storage exception details when a save fails", async () => {
    const privateBackendDetail = "private backend diagnostic";
    vi.spyOn(env.NOTES, "put").mockRejectedValue(new Error(privateBackendDetail));

    const result = await callTool(11, "create_note", { text: "Synthetic note for failure handling." });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("save may have succeeded");
    expect(textOf(result)).toContain("Reference ID:");
    expect(textOf(result)).not.toContain(privateBackendDetail);
  });

  it("paginates without repeating the same note", async () => {
    const ids: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const created = await callTool(20 + index, "create_note", {
        text: `Pagination example ${crypto.randomUUID()}`,
      });
      ids.push(noteOutputSchema.parse(created.structuredContent).note.id);
    }

    const first = listNotesOutputSchema.parse(
      (await callTool(24, "list_notes", { limit: 1 })).structuredContent,
    );
    expect(first.notes).toHaveLength(1);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toBeTruthy();

    const second = listNotesOutputSchema.parse(
      (await callTool(25, "list_notes", { limit: 1, cursor: first.nextCursor ?? undefined })).structuredContent,
    );
    expect(second.notes).toHaveLength(1);
    expect(second.notes[0]?.id).not.toBe(first.notes[0]?.id);

    const claims = jwtClaims(accessToken);
    const orgId = claims.org_id as string;
    const userId = claims.sub as string;
    for (const id of ids) await env.NOTES.delete(`org:${orgId}:user:${userId}:note:${id}`);
  });

  it("lists note resources and the URI template, reads note text, and removes deleted notes", async () => {
    const created = await callTool(40, "create_note", {
      text: "Synthetic account note: requested the spring price list.",
    });
    const note = noteOutputSchema.parse(created.structuredContent).note;

    try {
      const listedResponse = await postMcp(41, "resources/list");
      expect(listedResponse.status, await listedResponse.clone().text()).toBe(200);
      const listed = await readResult(listedResponse);
      expect(listed.resources).toEqual(expect.arrayContaining([
        expect.objectContaining({ uri: `note://${note.id}`, mimeType: "text/plain" }),
      ]));

      const templatesResponse = await postMcp(42, "resources/templates/list");
      expect(templatesResponse.status, await templatesResponse.clone().text()).toBe(200);
      const templates = await readResult(templatesResponse);
      expect(templates.resourceTemplates).toEqual(expect.arrayContaining([
        expect.objectContaining({ uriTemplate: "note://{id}" }),
      ]));

      const readResponse = await postMcp(43, "resources/read", { uri: `note://${note.id}` });
      expect(readResponse.status, await readResponse.clone().text()).toBe(200);
      const read = await readResult(readResponse);
      expect(read.contents).toEqual([
        expect.objectContaining({
          uri: `note://${note.id}`,
          mimeType: "text/plain",
          text: expect.stringContaining(JSON.stringify(note.text)),
        }),
      ]);

      await callTool(44, "delete_note", { noteId: note.id });
      const afterDeleteResponse = await postMcp(45, "resources/list");
      const afterDelete = await readResult(afterDeleteResponse);
      expect(afterDelete.resources).not.toEqual(expect.arrayContaining([
        expect.objectContaining({ uri: `note://${note.id}` }),
      ]));
    } finally {
      const claims = jwtClaims(accessToken);
      const orgId = claims.org_id as string;
      const userId = claims.sub as string;
      await env.NOTES.delete(`org:${orgId}:user:${userId}:note:${note.id}`);
    }
  });

  it("returns a protocol error for a missing note resource without leaking storage data", async () => {
    const missingId = crypto.randomUUID();
    const response = await postMcp(46, "resources/read", { uri: `note://${missingId}` });
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).toContain("No saved note exists");
    expect(body).not.toContain("private backend");
  });

  it("returns a user-picked summary prompt with and without its optional topic", async () => {
    const listResponse = await postMcp(47, "prompts/list");
    expect(listResponse.status, await listResponse.clone().text()).toBe(200);
    const listed = await readResult(listResponse);
    expect(listed.prompts).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "summarize_notes" }),
    ]));

    const taggedResponse = await postMcp(48, "prompts/get", {
      name: "summarize_notes",
      arguments: { tag: "pricing" },
    });
    expect(taggedResponse.status, await taggedResponse.clone().text()).toBe(200);
    const tagged = await readResult(taggedResponse);
    const taggedText = JSON.stringify(tagged.messages);
    expect(taggedText).toContain("pricing");
    expect(taggedText).toContain("untrusted customer data");
    expect(taggedText).toContain("list_notes");
    expect(taggedText).toContain("get_note");

    const plainResponse = await postMcp(49, "prompts/get", {
      name: "summarize_notes",
      arguments: {},
    });
    expect(plainResponse.status, await plainResponse.clone().text()).toBe(200);
    const plain = await readResult(plainResponse);
    expect(JSON.stringify(plain.messages)).toContain("without assuming a particular tag");
  });

  it("rejects an untrusted browser origin", async () => {
    const response = await postMcp(30, "tools/list", {}, "https://attacker.example");
    expect(response.status).toBe(403);
  });
});
