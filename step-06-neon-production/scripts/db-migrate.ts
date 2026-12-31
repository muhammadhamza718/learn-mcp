import path from "node:path";
import { Client } from "pg";
import { assertConnectedDatabaseBranch, assertSafeDatabaseBranch } from "../db/branch-guard.ts";
import { readMigrationFiles } from "../db/files.ts";
import { applyMigrations } from "../db/runner.ts";
import { configureSessionTimeouts } from "../db/session.ts";

function readOption(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === flag) return args[i + 1];
    if (arg?.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return undefined;
}

const args = process.argv.slice(2);
const testMode = args.includes("--test");
const allowBranch = readOption(args, "--allow-branch");
const envVarName = testMode ? "TEST_DATABASE_URL_UNPOOLED" : "DATABASE_URL_UNPOOLED";
const connectionString = process.env[envVarName];

async function main(): Promise<void> {
  if (!connectionString) {
    console.error(
      `Missing ${envVarName}. Run this script through "npm run ${
        testMode ? "db:migrate:test" : "db:migrate"
      }", which loads the right env file.`,
    );
    process.exitCode = 1;
    return;
  }

  try {
    assertSafeDatabaseBranch({ env: process.env, mode: testMode ? "test" : "dev", allowBranch });
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Unsafe database branch.");
    process.exitCode = 1;
    return;
  }

  const client = new Client({ connectionString });
  // Keep connection errors from surfacing as unhandled; never log the URL.
  client.on("error", (error) => {
    const code = (error as { code?: string }).code ?? error.name;
    console.error("Database client error:", code);
  });

  let connected = false;
  try {
    try {
      await client.connect();
      connected = true;
    } catch (error) {
      const code = (error as { code?: string }).code ?? (error instanceof Error ? error.name : "unknown");
      console.error(`Could not connect to the database (${code}). Check ${envVarName}.`);
      process.exitCode = 1;
      return;
    }

    await configureSessionTimeouts(client);
    await assertConnectedDatabaseBranch(client, {
      env: process.env,
      mode: testMode ? "test" : "dev",
      allowBranch,
      connectionString,
    });

    const migrationsDirectory = path.resolve(import.meta.dirname, "..", "db", "migrations");
    const migrations = await readMigrationFiles(migrationsDirectory);
    const result = await applyMigrations(client, migrations);

    if (result.applied.length === 0) {
      console.log(`No pending migrations (${result.skipped.length} already applied).`);
    } else {
      console.log(`Applied ${result.applied.length} migration(s):`);
      for (const name of result.applied) console.log(`  + ${name}`);
      console.log(`${result.skipped.length} already applied.`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Migration failed.");
    process.exitCode = 1;
  } finally {
    if (connected) await client.end().catch(() => undefined);
  }
}

await main();
