import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      config: true,
      remoteBindings: false,
      miniflare: { kvNamespaces: ["NOTES"] },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
  },
});
