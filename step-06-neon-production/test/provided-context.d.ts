import "vitest";

declare module "vitest" {
  export interface ProvidedContext {
    /** Deserialized D1 auth migrations, applied by test/setup.ts. */
    authMigrations: import("cloudflare:test").D1Migration[];
    /** Direct (unpooled) connection URL for the dedicated Neon test branch. */
    testDirectDatabaseUrl: string;
    /** Neon branch id for `.env.test`, checked against the live connection. */
    testBranchId: string;
    /** SQL from db/migrations/0006_connector_role.sql, for an idempotency test. */
    connectorRoleMigrationSql: string;
    /** SQL from db/migrations/0007_row_level_security.sql, for hardening tests. */
    rowLevelSecurityMigrationSql: string;
  }
}
