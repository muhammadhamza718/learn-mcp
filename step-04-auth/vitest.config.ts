import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const authMigrations = await readD1Migrations("./migrations");

export default defineConfig({
  plugins: [
    cloudflareTest({
      config: true,
      remoteBindings: false,
      miniflare: {
        kvNamespaces: ["NOTES"],
        d1Databases: ["AUTH_DB"],
        bindings: {
          BETTER_AUTH_SECRET: "step-04-test-only-value-not-a-production-secret",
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
    provide: {
      authMigrations,
    },
  },
});
