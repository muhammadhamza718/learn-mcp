import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { registerNoteResources } from "./resources";
import { registerNoteTools } from "./notes";
import { registerNotesPrompt } from "./prompts";

function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-03",
    version: "1.0.0",
  });

  registerNoteTools(server, () => mcpHandler.notify.resourcesChanged());
  registerNoteResources(server);
  registerNotesPrompt(server);

  return server;
}

const mcpHandler = createMcpHandler(createServer);

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
