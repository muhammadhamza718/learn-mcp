import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-06",
		compatibilityDate: "2026-12-28",
		entrypoint: "src/index.ts",
		workersDev: true,
		env: {
			// Step 06 sign-in database (Better Auth only); sales data lives in Neon from step 5 onward.
			AUTH_DB: bindings.d1({
				id: "08094732-5e0f-4e59-86fc-8118c48210fb",
				name: "learn-mcp-step-06-auth",
			}),
			// Vetted company IdP origins, used only on Better Auth SSO routes.
			SSO_TRUSTED_IDP_ORIGINS: bindings.text(""),
			// Set with `cf workers secrets update`; `.dev.vars` supplies them in cf dev.
			BETTER_AUTH_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.secret(),
			MCP_RESOURCE_URL: bindings.secret(),
			// Hyperdrive pools and authenticates connections to Neon's step-06
			// production branch as the least-privilege mcp_connector role. Locally,
			// `cf dev` reads the dev branch connection string from the git-ignored
			// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in `.env.local`.
			HYPERDRIVE: bindings.hyperdrive({
				id: "daaafa154d914d0188b2e892a80d4434",
			}),
		},
	},
});
