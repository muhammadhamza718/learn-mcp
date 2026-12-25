import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-05",
		compatibilityDate: "2026-12-24",
		entrypoint: "src/index.ts",
		workersDev: true,
		env: {
			// Step 05 KV namespace for the copied notes code; step 5 replaces notes with Neon and removes this binding.
			NOTES: bindings.kv({
				id: "46e58b2377b342cfae253213c8549282",
			}),
			// Step 05 sign-in database (Better Auth only); sales data lives in Neon from step 5 onward.
			AUTH_DB: bindings.d1({
				id: "edf31c3d-a3ad-47fd-9cac-29856ce73c46",
				name: "learn-mcp-step-05-auth",
			}),
			// Vetted company IdP origins, used only on Better Auth SSO routes.
			SSO_TRUSTED_IDP_ORIGINS: bindings.text(""),
			// Set with `cf workers secrets update`; `.dev.vars` supplies them in cf dev.
			BETTER_AUTH_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.secret(),
			MCP_RESOURCE_URL: bindings.secret(),
			// Neon pooled connection string; `neon deploy` wrote it to `.env.local`, and `.dev.vars` supplies it to `cf dev`.
			DATABASE_URL: bindings.secret(),
		},
	},
});
