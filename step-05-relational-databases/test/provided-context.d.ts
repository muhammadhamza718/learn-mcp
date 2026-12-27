import "vitest";

declare module "vitest" {
  export interface ProvidedContext {
    /** Deserialized D1 auth migrations, applied by test/setup.ts. */
    authMigrations: import("cloudflare:test").D1Migration[];
    /** Direct (unpooled) connection URL for the dedicated Neon test branch. */
    testDirectDatabaseUrl: string;
  }
}
