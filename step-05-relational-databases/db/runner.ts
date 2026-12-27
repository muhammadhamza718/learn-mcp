import type { Client } from "pg";

/** One numbered SQL migration, as read from db/migrations/. */
export interface Migration {
  name: string;
  sql: string;
}

export interface ApplyMigrationsOptions {
  /** Schema that holds the tracking table; defaults to "public". */
  trackingSchema?: string;
}

export interface ApplyMigrationsResult {
  /** Migration names applied during this call, in order. */
  applied: string[];
  /** Migration names already recorded in the tracking table. */
  skipped: string[];
}

const MIGRATION_NAME_PATTERN = /^\d{4}_[a-z0-9_]+\.sql$/;
const SCHEMA_NAME_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;
const TRACKING_TABLE = "schema_migrations";
// Any fixed bigint works; it only has to be the same for every runner process.
const ADVISORY_LOCK_KEY = "505001";

function normalizeSql(sql: string): string {
  // Checksums must not depend on whether Git checked the file out with CRLF or LF.
  return sql.replace(/\r\n/g, "\n");
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function sortAndValidate(migrations: Migration[]): Migration[] {
  // Compare code units, not locale rules, so the order is the same everywhere.
  const sorted = [...migrations].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const names = new Set<string>();
  const prefixes = new Set<string>();
  for (const migration of sorted) {
    if (!MIGRATION_NAME_PATTERN.test(migration.name)) {
      throw new Error(
        `Migration name "${migration.name}" must look like 0001_short_description.sql`,
      );
    }
    if (names.has(migration.name)) {
      throw new Error(`Migration "${migration.name}" was listed twice.`);
    }
    names.add(migration.name);
    const prefix = migration.name.slice(0, 4);
    if (prefixes.has(prefix)) {
      throw new Error(`Two migrations share the number ${prefix}; numbers must be unique.`);
    }
    prefixes.add(prefix);
  }
  return sorted;
}

/**
 * Applies pending migrations once, in filename order, and records each in a
 * tracking table. Each migration runs in its own transaction with its tracking
 * row, so a failure rolls back that migration completely and stops the run.
 */
export async function applyMigrations(
  client: Client,
  migrations: Migration[],
  options: ApplyMigrationsOptions = {},
): Promise<ApplyMigrationsResult> {
  const trackingSchema = options.trackingSchema ?? "public";
  if (!SCHEMA_NAME_PATTERN.test(trackingSchema)) {
    throw new Error(`Invalid tracking schema name: "${trackingSchema}".`);
  }

  const sorted = sortAndValidate(migrations);
  const qualifiedTable = `"${trackingSchema}"."${TRACKING_TABLE}"`;

  await client.query("SELECT pg_advisory_lock($1::bigint)", [ADVISORY_LOCK_KEY]);
  try {
    // Create the tracking schema and table in one transaction, while holding
    // the advisory lock, so a failed setup leaves no half-created tracking state.
    await client.query("BEGIN");
    try {
      if (trackingSchema !== "public") {
        await client.query(`CREATE SCHEMA IF NOT EXISTS "${trackingSchema}"`);
      }
      await client.query(
        `CREATE TABLE IF NOT EXISTS ${qualifiedTable} (
          name text PRIMARY KEY,
          checksum text NOT NULL,
          applied_at timestamptz NOT NULL DEFAULT now()
        )`,
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }

    const recorded = await client.query<{ name: string; checksum: string }>(
      `SELECT name, checksum FROM ${qualifiedTable} ORDER BY name`,
    );
    const byName = new Map(sorted.map((migration) => [migration.name, migration]));
    const alreadyApplied = new Set<string>();
    let highestAppliedName = "";

    // Validate every recorded migration before applying anything new.
    for (const row of recorded.rows) {
      const migration = byName.get(row.name);
      if (!migration) {
        throw new Error(
          `Applied migration ${row.name} is missing from the migrations directory. Restore the file instead of deleting it.`,
        );
      }
      const checksum = await sha256Hex(normalizeSql(migration.sql));
      if (checksum !== row.checksum) {
        throw new Error(
          `Migration ${row.name} was modified after it was applied (checksum mismatch). Add a new migration instead.`,
        );
      }
      alreadyApplied.add(row.name);
      if (row.name > highestAppliedName) highestAppliedName = row.name;
    }

    // A new migration must sort after every applied migration; inserting an
    // older prefix later would run it out of order.
    if (highestAppliedName) {
      for (const migration of sorted) {
        if (alreadyApplied.has(migration.name)) continue;
        if (migration.name < highestAppliedName) {
          throw new Error(
            `New migration ${migration.name} sorts before already-applied migration ${highestAppliedName}. Add it after the latest applied number instead.`,
          );
        }
      }
    }

    const applied: string[] = [];
    const skipped: string[] = [];

    for (const migration of sorted) {
      if (alreadyApplied.has(migration.name)) {
        skipped.push(migration.name);
        continue;
      }

      const sql = normalizeSql(migration.sql);
      const checksum = await sha256Hex(sql);

      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          `INSERT INTO ${qualifiedTable} (name, checksum) VALUES ($1, $2)`,
          [migration.name, checksum],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`Migration ${migration.name} failed and was rolled back: ${reason}`);
      }
      applied.push(migration.name);
    }

    return { applied, skipped };
  } finally {
    await client
      .query("SELECT pg_advisory_unlock($1::bigint)", [ADVISORY_LOCK_KEY])
      .catch(() => undefined);
  }
}
