import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { registerNoteTools } from "./notes";

function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-02",
    version: "1.0.0",
  });

  registerNoteTools(server);

  return server;
}

const mcpHandler = createMcpHandler(createServer);

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
