import { DatabaseSync } from "node:sqlite";
import { getAuthOptions } from "./src/auth-options";

const env = {
  BETTER_AUTH_SECRET: "generate-only-secret-generate-only-secret-32-chars",
  BETTER_AUTH_URL: "http://localhost:8787",
  MCP_RESOURCE_URL: "http://localhost:8787/mcp",
  SSO_TRUSTED_IDP_ORIGINS: "",
} as unknown as Env;

// Better Auth CLI introspects an empty local SQLite database to generate D1-compatible SQL.
// The Worker uses the D1 binding from src/auth-options.ts instead.
export const auth = {
  options: {
    ...getAuthOptions(env),
    database: new DatabaseSync(":memory:"),
  },
};

export default auth;
