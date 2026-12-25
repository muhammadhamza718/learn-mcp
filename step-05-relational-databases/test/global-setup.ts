import path from "node:path";
import { Client } from "pg";
import { assertConnectedDatabaseBranch, assertSafeDatabaseBranch } from "../db/branch-guard.ts";
import { readMigrationFiles } from "../db/files.ts";
import { applyMigrations } from "../db/runner.ts";
import { configureSessionTimeouts } from "../db/session.ts";
import { TEST_BRANCH_MARKER } from "./constants.ts";
import { normalizedEndpoint, readEnvFile, requireEnv } from "./test-env.ts";

const ENV_FILE = ".env.test";

/**
 * Vitest global setup: rebuilds the dedicated test branch's schemas from
 * scratch and applies the real migrations before any test runs.
 */
export default async function setup(): Promise<void> {
  const env = readEnvFile(ENV_FILE);
  const pooled = requireEnv(env, "TEST_DATABASE_URL", ENV_FILE);
  const direct = requireEnv(env, "TEST_DATABASE_URL_UNPOOLED", ENV_FILE);
  const testBranchName = assertSafeDatabaseBranch({ env, mode: "test" });

  const testEndpoint = normalizedEndpoint(direct);
  if (normalizedEndpoint(pooled) !== testEndpoint) {
    throw new Error(
      "TEST_DATABASE_URL and TEST_DATABASE_URL_UNPOOLED point at different branches.",
    );
  }

  // Safety guard: never reset a branch that the local dev server also uses.
  for (const devFile of [".env.local", ".dev.vars"]) {
    let devEnv;
    try {
      devEnv = readEnvFile(devFile);
    } catch {
      continue;
    }
    if (devEnv.DATABASE_URL && normalizedEndpoint(devEnv.DATABASE_URL) === testEndpoint) {
      throw new Error(
        `Refusing to run tests: ${ENV_FILE} points at the same branch as ${devFile}. Use the dedicated test branch.`,
      );
    }
    if (devEnv.NEON_BRANCH?.trim() === testBranchName) {
      throw new Error(
        `Refusing to run tests: ${devFile} also uses branch "${testBranchName}". Use the dedicated test branch.`,
      );
    }
  }

  const client = new Client({ connectionString: direct });
  client.on("error", () => undefined);
  let connected = false;
  try {
    try {
      await client.connect();
      connected = true;
    } catch (error) {
      const code = (error as { code?: string }).code ?? "unknown";
      throw new Error(`Could not connect to the test database (${code}). Check ${ENV_FILE}.`);
    }

    await configureSessionTimeouts(client);
    await assertConnectedDatabaseBranch(client, {
      env,
      mode: "test",
      connectionString: direct,
    });

    // The test branch belongs to the test run, so its schemas are rebuilt each run.
    await client.query(`
      DROP SCHEMA IF EXISTS test_fixtures CASCADE;
      DROP SCHEMA IF EXISTS public CASCADE;
      DROP SCHEMA IF EXISTS staging CASCADE;
      CREATE SCHEMA public;
      CREATE SCHEMA test_fixtures;
    `);

    const migrations = await readMigrationFiles(path.resolve(process.cwd(), "db", "migrations"));
    const result = await applyMigrations(client, migrations);

    await client.query(`
      CREATE TABLE test_fixtures.run_marker (
        run_id text PRIMARY KEY,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      INSERT INTO test_fixtures.run_marker (run_id) VALUES ('${TEST_BRANCH_MARKER}');
    `);

    console.log(
      `[test-db] Rebuilt "${testBranchName}" schemas; applied ${result.applied.length} migration(s).`,
    );
  } finally {
    if (connected) await client.end().catch(() => undefined);
  }
}
