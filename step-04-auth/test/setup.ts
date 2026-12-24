import { env } from "cloudflare:workers";
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { beforeAll, inject } from "vitest";

beforeAll(async () => {
  const migrations = inject("authMigrations") as D1Migration[];
  await applyD1Migrations(env.AUTH_DB, migrations);
});
