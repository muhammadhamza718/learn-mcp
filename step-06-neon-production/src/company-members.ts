import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { identityFromAuthInfo } from "./request-identity";
import { toolError } from "./tool-result";

/** Admin-only D1 tool from step 4; it is unrelated to the Neon sales tables. */
export function registerCompanyMemberTools(server: McpServer): void {
  const listCompanyMembersInput = z.object({});

  const memberOutputSchema = z.object({
    userId: z.string(),
    role: z.string(),
  });

  const listCompanyMembersOutput = z.object({
    members: z.array(memberOutputSchema),
  });

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List all members of your company with their roles. Only company admins can call this tool; members receive a clear error.",
      inputSchema: listCompanyMembersInput,
      outputSchema: listCompanyMembersOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_, ctx) => {
      const identity = identityFromAuthInfo(ctx.http?.authInfo);
      if (identity.role !== "admin") {
        return toolError(
          `Only company admins can list company members. Your role is ${identity.role}.`,
        );
      }

      const members = await env.AUTH_DB
        .prepare("SELECT userId, role FROM member WHERE organizationId = ?")
        .bind(identity.orgId)
        .all<{ userId: string; role: string }>();

      const result = listCompanyMembersOutput.parse({
        members: members.results.map((m) => ({ userId: m.userId, role: m.role })),
      });

      return {
        content: [
          {
            type: "text",
            text:
              `Company members: ${result.members
                .map((m) => `${m.userId} (${m.role})`)
                .join(", ") || "none"}`,
          },
        ],
        structuredContent: result,
      };
    },
  );
}
