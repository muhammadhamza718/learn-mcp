import { readFileSync } from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { requireEnv, readEnvFile } from "./test/test-env.ts";

const authMigrations = await readD1Migrations("./migrations");
const connectorRoleMigrationSql = readFileSync(
  path.resolve(import.meta.dirname, "db", "migrations", "0006_connector_role.sql"),
  "utf8",
);
const rowLevelSecurityMigrationSql = readFileSync(
  path.resolve(import.meta.dirname, "db", "migrations", "0007_row_level_security.sql"),
  "utf8",
);

// Test runs use the dedicated Neon test branch, never the dev or production branch.
const testEnv = readEnvFile(".env.test");
const testDirectDatabaseUrl = requireEnv(testEnv, "TEST_DATABASE_URL_UNPOOLED", ".env.test");
const testBranchId = requireEnv(testEnv, "TEST_BRANCH_ID", ".env.test");
// The Hyperdrive binding gets its local connection string from `.env.test`
// through Vite's test-mode env loading; fail early if the key is missing.
requireEnv(
  testEnv,
  "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE",
  ".env.test",
);

export default defineConfig({
  plugins: [
    cloudflareTest({
      config: true,
      remoteBindings: false,
      miniflare: {
        d1Databases: ["AUTH_DB"],
        bindings: {
          BETTER_AUTH_SECRET: "step-06-test-only-value-not-a-production-secret",
          BETTER_AUTH_URL: "http://localhost:8787",
          MCP_RESOURCE_URL: "http://localhost:8787/mcp",
          SSO_TRUSTED_IDP_ORIGINS: "https://idp.example.test",
        },
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["test/setup.ts"],
    globalSetup: ["test/global-setup.ts"],
    // All test files share one remote Neon test branch; run files one at a
    // time so seed/fixture data from one file cannot race another's assertions.
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 30_000,
    provide: {
      authMigrations,
      testDirectDatabaseUrl,
      testBranchId,
      connectorRoleMigrationSql,
      rowLevelSecurityMigrationSql,
    },
  },
});
