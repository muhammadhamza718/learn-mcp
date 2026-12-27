import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Teaching example only. This function is deliberately not imported by index.ts.
 * Its vague name, missing description, and loose schema make model selection harder.
 */
export function registerBadToolDesignExample(server: McpServer): void {
  server.registerTool(
    "manage",
    {
      inputSchema: z.object({
        action: z.string().optional(),
        value: z.string().optional(),
      }),
    },
    async ({ action, value }) => ({
      content: [
        {
          type: "text",
          text: `Action: ${action ?? "none"}; value: ${value ?? "none"}`,
        },
      ],
    }),
  );
}
