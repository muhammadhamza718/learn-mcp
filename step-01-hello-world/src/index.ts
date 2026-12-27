import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const greetInput = z.object({
  name: z.string().min(1).max(80),
});

const greetOutput = z.object({
  message: z.string(),
});

const getTimeInput = z.object({
  timezone: z.string().min(1).max(64).optional(),
});

const getTimeOutput = z.object({
  isoTimestampUtc: z.string(),
  timezone: z.string(),
  localTime: z.string(),
});

function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "1.0.0",
  });

  server.registerTool(
    "greet",
    {
      description:
        "Return a friendly greeting for a person. Use this when the user asks for a greeting; provide their name as plain text (1–80 characters).",
      inputSchema: greetInput,
      outputSchema: greetOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const cleanName = name.trim();
      if (cleanName.length === 0) {
        return {
          content: [{ type: "text", text: "Please provide a non-blank name." }],
          isError: true,
        };
      }

      const result = greetOutput.parse({ message: `Hello, ${cleanName}!` });
      return {
        content: [{ type: "text", text: result.message }],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      description:
        "Return the current time. Optionally provide an IANA time zone such as Asia/Karachi or Europe/London; if omitted, the result uses UTC.",
      inputSchema: getTimeInput,
      outputSchema: getTimeOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const requestedTimezone = timezone ?? "UTC";
      let formatter: Intl.DateTimeFormat;

      try {
        formatter = new Intl.DateTimeFormat("en-GB", {
          dateStyle: "full",
          timeStyle: "long",
          timeZone: requestedTimezone,
        });
      } catch {
        return {
          content: [
            {
              type: "text",
              text: `Invalid IANA time zone: ${requestedTimezone}. Try a value such as UTC or Asia/Karachi.`,
            },
          ],
          isError: true,
        };
      }

      const now = new Date();
      const result = getTimeOutput.parse({
        isoTimestampUtc: now.toISOString(),
        timezone: formatter.resolvedOptions().timeZone,
        localTime: formatter.format(now),
      });

      return {
        content: [
          {
            type: "text",
            text: `${result.localTime} (${result.timezone}); UTC: ${result.isoTimestampUtc}`,
          },
        ],
        structuredContent: result,
      };
    },
  );

  return server;
}

const mcpHandler = createMcpHandler(createServer);

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
