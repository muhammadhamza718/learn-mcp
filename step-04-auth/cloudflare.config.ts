import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-04",
		compatibilityDate: "2026-12-18",
		entrypoint: "src/index.ts",
		workersDev: true,
		env: {
			// Replace with the new Step 04 KV namespace ID from `npx cf kv namespaces create learn-mcp-step-04-notes` before deploy.
			NOTES: bindings.kv({
				id: "6a1e8f815b2d44c39b9b19713fce73ac",
			}),
			// Replace the placeholder ID with the UUID printed by `cf d1 create --name learn-mcp-step-04-auth` before deploy.
			AUTH_DB: bindings.d1({
				id: "f9773217-ce81-456d-a431-59961ff60a33",
				name: "learn-mcp-step-04-auth",
			}),
			// Vetted company IdP origins, used only on Better Auth SSO routes.
			SSO_TRUSTED_IDP_ORIGINS: bindings.text(""),
			// Set with `cf workers secrets update`; `.dev.vars` supplies them in cf dev.
			BETTER_AUTH_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.secret(),
			MCP_RESOURCE_URL: bindings.secret(),
		},
	},
});
