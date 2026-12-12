import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-03",
		compatibilityDate: "2026-12-12",
		entrypoint: "src/index.ts",
		workersDev: true,
		env: {
			NOTES: bindings.kv({
				id: "22a5e1eba9a14ca39cafdf251d89f551",
			}),
		},
	},
});
