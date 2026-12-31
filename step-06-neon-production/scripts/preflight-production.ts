import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "pg";
import { assertConnectedDatabaseBranch } from "../db/branch-guard.ts";
import { configureSessionTimeouts } from "../db/session.ts";

const STEP_ROOT = path.resolve(import.meta.dirname, "..");
const PRODUCTION_BRANCH = "step-06";
const DATABASE_NAME = "neondb";
const CONNECTOR_ROLE = "mcp_connector";
const OWNER_URL_ENV = "DATABASE_URL_UNPOOLED";
const CONNECTOR_URL_ENV = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";
const REQUIRED_SECRETS = [
  "BETTER_AUTH_SECRET",
  "BETTER_AUTH_URL",
  "MCP_RESOURCE_URL",
] as const;
const FORBIDDEN_SECRETS = ["DATABASE_URL", "DATABASE_URL_UNPOOLED"] as const;
const BUSINESS_TABLES = [
  { schema: "public", table: "categories" },
  { schema: "public", table: "customers" },
  { schema: "public", table: "order_items" },
  { schema: "public", table: "orders" },
  { schema: "public", table: "products" },
  { schema: "staging", table: "flat_sales" },
] as const;
const BUSINESS_TABLE_FILTER = BUSINESS_TABLES.map(
  ({ schema, table }) => `('${schema}', '${table}')`,
).join(", ");
const TENANT_POLICY_PATTERN =
  /org_id\s*=\s*current_setting\('app\.tenant_id'::text,\s*true\)/u;

export interface ProductionTarget {
  branchId: string;
  ownerConnectionString: string;
  connectorConnectionString: string;
  host: string;
  port: number;
  database: string;
}

export interface CloudflareBindings {
  workerName: string;
  authDatabaseId: string;
  hyperdriveId: string;
}

export interface MigrationRecord {
  name: string;
  checksum: string;
}

interface CheckResult {
  name: string;
  ok: boolean;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function parsePostgresUrl(value: string, name: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} is not a valid URL.`);
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error(`${name} must use the postgres:// or postgresql:// scheme.`);
  }
  return url;
}

function normalizedEndpoint(url: URL): string {
  const host = url.hostname.replace("-pooler.", ".");
  return `${host}:${url.port || "5432"}`;
}

/** Validates the git-ignored `.env.production` values without printing any of them. */
export function parseProductionTarget(
  env: Record<string, string | undefined>,
): ProductionTarget {
  const branch = (env.NEON_BRANCH ?? "").trim();
  if (branch !== PRODUCTION_BRANCH) {
    throw new Error(
      `Refusing preflight: NEON_BRANCH must be "${PRODUCTION_BRANCH}" (got "${branch || "missing"}"). Run "npm run preflight:production" so Node loads .env.production.`,
    );
  }

  const branchId = (env.NEON_BRANCH_ID ?? "").trim();
  if (!/^br-[a-z0-9-]+$/u.test(branchId)) {
    throw new Error(
      "Refusing preflight: NEON_BRANCH_ID is missing or invalid in .env.production.",
    );
  }

  const ownerConnectionString = (env[OWNER_URL_ENV] ?? "").trim();
  const connectorConnectionString = (env[CONNECTOR_URL_ENV] ?? "").trim();
  if (!ownerConnectionString) {
    throw new Error(
      `Missing ${OWNER_URL_ENV}. Run "npm run preflight:production" to load .env.production.`,
    );
  }
  if (!connectorConnectionString) {
    throw new Error(
      `Missing ${CONNECTOR_URL_ENV}. Run "npm run preflight:production" to load .env.production.`,
    );
  }

  const ownerUrl = parsePostgresUrl(ownerConnectionString, OWNER_URL_ENV);
  const connectorUrl = parsePostgresUrl(connectorConnectionString, CONNECTOR_URL_ENV);
  if (connectorUrl.username !== CONNECTOR_ROLE) {
    throw new Error(`${CONNECTOR_URL_ENV} must connect as ${CONNECTOR_ROLE}.`);
  }
  if (ownerUrl.pathname !== `/${DATABASE_NAME}` || connectorUrl.pathname !== `/${DATABASE_NAME}`) {
    throw new Error(`Both production database URLs must target ${DATABASE_NAME}.`);
  }
  if (normalizedEndpoint(ownerUrl) !== normalizedEndpoint(connectorUrl)) {
    throw new Error(
      `${OWNER_URL_ENV} and ${CONNECTOR_URL_ENV} point at different Neon branches.`,
    );
  }

  return {
    branchId,
    ownerConnectionString,
    connectorConnectionString,
    host: ownerUrl.hostname,
    port: Number(ownerUrl.port || "5432"),
    database: DATABASE_NAME,
  };
}

/** Reads the Worker, D1 and Hyperdrive IDs from cloudflare.config.ts. */
export function parseCloudflareBindings(source: string): CloudflareBindings {
  const workerName = /worker:\s*\{[\s\S]*?\bname:\s*"([^"]+)"/u.exec(source)?.[1];
  const authDatabaseId =
    /AUTH_DB:\s*bindings\.d1\(\{[\s\S]*?\bid:\s*"([^"]+)"/u.exec(source)?.[1];
  const hyperdriveId =
    /HYPERDRIVE:\s*bindings\.hyperdrive\(\{[\s\S]*?\bid:\s*"([^"]+)"/u.exec(source)?.[1];

  if (!workerName || !authDatabaseId || !hyperdriveId) {
    throw new Error(
      "Could not read the Worker, D1 and Hyperdrive IDs from cloudflare.config.ts.",
    );
  }
  return { workerName, authDatabaseId, hyperdriveId };
}

export function validateMigrationRecords(
  recorded: MigrationRecord[],
  local: MigrationRecord[],
): string {
  const recordedNames = recorded.map((row) => row.name);
  const localNames = local.map((row) => row.name);
  assert(
    JSON.stringify(recordedNames) === JSON.stringify(localNames),
    `Applied migrations differ from local files. Applied: ${JSON.stringify(recordedNames)}; local: ${JSON.stringify(localNames)}.`,
  );

  const checksums = new Map(local.map((row) => [row.name, row.checksum]));
  for (const row of recorded) {
    assert(
      checksums.get(row.name) === row.checksum,
      `Migration ${row.name} was modified after it was applied (checksum mismatch).`,
    );
  }
  return `${local.length} migration(s) applied with matching checksums`;
}

export function validateHyperdriveConfig(
  config: unknown,
  expected: { id: string; host: string; port: number; database: string },
): string {
  assert(
    typeof config === "object" && config !== null,
    "Hyperdrive configuration response was not an object.",
  );
  const record = config as {
    id?: unknown;
    name?: unknown;
    origin?: {
      host?: unknown;
      port?: unknown;
      database?: unknown;
      scheme?: unknown;
      user?: unknown;
    };
    caching?: { disabled?: unknown };
  };
  const origin = record.origin;
  assert(record.id === expected.id, "Hyperdrive config ID does not match cloudflare.config.ts.");
  assert(origin, "Hyperdrive configuration has no origin.");
  assert(origin.host === expected.host, "Hyperdrive origin host does not match production Neon.");
  assert(
    Number(origin.port) === expected.port,
    "Hyperdrive origin port does not match production Neon.",
  );
  assert(
    origin.database === expected.database,
    "Hyperdrive origin database does not match production Neon.",
  );
  assert(
    origin.scheme === "postgres" || origin.scheme === "postgresql",
    "Hyperdrive origin scheme must be postgres.",
  );
  assert(
    origin.user === CONNECTOR_ROLE,
    `Hyperdrive origin must connect as ${CONNECTOR_ROLE}.`,
  );
  assert(
    record.caching?.disabled === true,
    "Hyperdrive query caching must be disabled.",
  );
  return `${String(record.name ?? expected.id)} -> ${expected.host}:${expected.port}/${expected.database} as ${CONNECTOR_ROLE}, caching disabled`;
}

export function validateWorkerSecrets(secrets: unknown): string {
  assert(Array.isArray(secrets), "Cloudflare Worker secrets response was not a list.");
  const names = new Set(
    secrets
      .map((entry) =>
        typeof entry === "object" && entry !== null
          ? (entry as { name?: unknown }).name
          : undefined,
      )
      .filter((name): name is string => typeof name === "string"),
  );
  const missing = REQUIRED_SECRETS.filter((name) => !names.has(name));
  if (missing.length > 0) {
    throw new Error(`Missing Worker secret(s): ${missing.join(", ")}.`);
  }
  const forbidden = FORBIDDEN_SECRETS.filter((name) => names.has(name));
  if (forbidden.length > 0) {
    throw new Error(
      `Remove direct database secret(s) ${forbidden.join(", ")}; the Worker must use the HYPERDRIVE binding.`,
    );
  }
  return `${REQUIRED_SECRETS.join(", ")} present; no direct database URL secret`;
}

function cfOutputError(output: string): string {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(output.slice(start, end + 1)) as {
        error?: { message?: unknown };
      };
      if (typeof parsed.error?.message === "string") return parsed.error.message;
    } catch {
      // Fall back to a short, whitespace-collapsed message below.
    }
  }
  return output.replace(/\s+/gu, " ").trim().slice(0, 200);
}

function cfBinPath(): string {
  const require = createRequire(import.meta.url);
  const packageJson = require.resolve("cf/package.json");
  return path.join(path.dirname(packageJson), "bin", "cf");
}

function runCf(args: string[]): string {
  // Do not leak database credentials loaded from .env.production into the CLI child process.
  const env = { ...process.env };
  delete env.DATABASE_URL;
  delete env[OWNER_URL_ENV];
  delete env[CONNECTOR_URL_ENV];
  const result = spawnSync(process.execPath, [cfBinPath(), ...args], {
    cwd: STEP_ROOT,
    encoding: "utf8",
    timeout: 60_000,
    env,
    maxBuffer: 1024 * 1024,
  });
  if (result.error) {
    throw new Error(`Could not run the Cloudflare CLI: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = cfOutputError(`${result.stderr ?? ""}\n${result.stdout ?? ""}`);
    throw new Error(
      `Cloudflare CLI failed for "cf ${args.slice(0, 3).join(" ")}"${detail ? `: ${detail}` : ` (exit ${result.status})`}.`,
    );
  }
  return result.stdout ?? "";
}

function parseCfJson<T>(label: string, output: string): T {
  try {
    return JSON.parse(output) as T;
  } catch {
    throw new Error(`Could not parse ${label} output from the Cloudflare CLI.`);
  }
}

async function withPg<T>(
  connectionString: string,
  run: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ connectionString, connectionTimeoutMillis: 10_000 });
  client.on("error", () => undefined);
  let connected = false;
  try {
    try {
      await client.connect();
      connected = true;
    } catch (error) {
      const code =
        (error as { code?: string }).code ??
        (error instanceof Error ? error.name : "unknown");
      throw new Error(`Could not connect to production Neon (${code}).`);
    }
    await configureSessionTimeouts(client);
    return await run(client);
  } finally {
    if (connected) await client.end().catch(() => undefined);
  }
}

async function localMigrations(): Promise<MigrationRecord[]> {
  const directory = path.resolve(STEP_ROOT, "db", "migrations");
  const files = (await readdir(directory)).filter((file) => file.endsWith(".sql")).sort();
  assert(files.length > 0, "No migration files found in db/migrations.");
  const migrations: MigrationRecord[] = [];
  for (const file of files) {
    const sql = (await readFile(path.join(directory, file), "utf8")).replace(/\r\n/g, "\n");
    migrations.push({
      name: file,
      checksum: createHash("sha256").update(sql).digest("hex"),
    });
  }
  return migrations;
}

async function main(): Promise<number> {
  let target: ProductionTarget;
  let bindings: CloudflareBindings;
  try {
    target = parseProductionTarget(process.env);
    bindings = parseCloudflareBindings(
      await readFile(path.resolve(STEP_ROOT, "cloudflare.config.ts"), "utf8"),
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }

  const results: CheckResult[] = [];
  async function check(name: string, run: () => Promise<string>): Promise<void> {
    try {
      const detail = await run();
      results.push({ name, ok: true });
      console.log(`PASS  ${name}: ${detail}`);
    } catch (error) {
      results.push({ name, ok: false });
      console.log(`FAIL  ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const guardEnv = {
    NEON_BRANCH: PRODUCTION_BRANCH,
    NEON_BRANCH_ID: target.branchId,
  };

  await check("production Neon branch and migrations", async () =>
    withPg(target.ownerConnectionString, async (client) => {
      await assertConnectedDatabaseBranch(client, {
        env: guardEnv,
        mode: "dev",
        connectionString: target.ownerConnectionString,
      });
      const pendingOrRecorded = await client.query<MigrationRecord>(
        "SELECT name, checksum FROM public.schema_migrations ORDER BY name",
      );
      const detail = validateMigrationRecords(pendingOrRecorded.rows, await localMigrations());
      return `branch "${PRODUCTION_BRANCH}" (${target.branchId}); ${detail}`;
    }),
  );

  await check("production connector login and least-privilege role", async () =>
    withPg(target.connectorConnectionString, async (client) => {
      await assertConnectedDatabaseBranch(client, {
        env: guardEnv,
        mode: "dev",
        connectionString: target.connectorConnectionString,
      });
      const identity = await client.query<{
        role: string;
        database: string;
        rolsuper: boolean;
        rolcanlogin: boolean;
        rolcreatedb: boolean;
        rolcreaterole: boolean;
        rolreplication: boolean;
        rolbypassrls: boolean;
        memberships: number;
      }>(`
        SELECT current_user AS role,
               current_database() AS database,
               r.rolsuper,
               r.rolcanlogin,
               r.rolcreatedb,
               r.rolcreaterole,
               r.rolreplication,
               r.rolbypassrls,
               (SELECT count(*)::int
                  FROM pg_catalog.pg_auth_members m
                  JOIN pg_catalog.pg_roles member ON member.oid = m.member
                 WHERE member.rolname = current_user) AS memberships
          FROM pg_catalog.pg_roles r
         WHERE r.rolname = current_user
      `);
      const row = identity.rows[0];
      assert(row, "Connector identity query returned no row.");
      assert(row.role === CONNECTOR_ROLE, `Connector logged in as ${row.role}.`);
      assert(row.database === DATABASE_NAME, "Connector reached a different database.");
      assert(
        !row.rolsuper &&
          row.rolcanlogin &&
          !row.rolcreatedb &&
          !row.rolcreaterole &&
          !row.rolreplication &&
          !row.rolbypassrls,
        "Connector role has unsafe attributes.",
      );
      assert(row.memberships === 0, "Connector role is a member of another database role.");

      const privileges = await client.query<{
        database_create: boolean;
        public_create: boolean;
        orders_select: boolean;
        migrations_select: boolean;
        staging_insert: boolean;
      }>(`
        SELECT has_database_privilege(current_user, current_database(), 'CREATE') AS database_create,
               has_schema_privilege(current_user, 'public', 'CREATE') AS public_create,
               has_table_privilege(current_user, 'public.orders', 'SELECT') AS orders_select,
               has_table_privilege(current_user, 'public.schema_migrations', 'SELECT') AS migrations_select,
               has_table_privilege(current_user, 'staging.flat_sales', 'INSERT') AS staging_insert
      `);
      const grants = privileges.rows[0];
      assert(grants, "Connector privilege query returned no row.");
      assert(
        !grants.database_create && !grants.public_create,
        "Connector role must not be able to create schemas or database objects.",
      );
      assert(grants.orders_select, "Connector role cannot read public.orders.");
      assert(
        !grants.migrations_select,
        "Connector role must not be able to read schema_migrations.",
      );
      assert(
        !grants.staging_insert,
        "Connector role must not be able to write staging.flat_sales.",
      );

      // Row-level security must fail closed when no tenant is set, and the
      // probes below set a synthetic transaction-local tenant so they exercise
      // the same policy path as the server's forTenant() helper.
      await client.query("BEGIN");
      try {
        const hidden = await client.query<{ orders: number; flat_sales: number }>(`
          SELECT (SELECT count(*)::int FROM public.orders) AS orders,
                 (SELECT count(*)::int FROM staging.flat_sales) AS flat_sales
        `);
        assert(
          hidden.rows[0]?.orders === 0 && hidden.rows[0]?.flat_sales === 0,
          "Connector saw business rows before a tenant was set; row-level security is not filtering.",
        );
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [
          "org_preflight_probe",
        ]);
        await client.query("SELECT 1 FROM public.orders LIMIT 1");
        await client.query("SELECT 1 FROM staging.flat_sales LIMIT 1");
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
      }
      return `${CONNECTOR_ROLE} on ${DATABASE_NAME}; no elevated attributes or memberships; orders readable under tenant context, schema_migrations hidden, staging read-only; zero rows without a tenant`;
    }),
  );

  await check("production row-level security and hardening", async () =>
    withPg(target.ownerConnectionString, async (client) => {
      await assertConnectedDatabaseBranch(client, {
        env: guardEnv,
        mode: "dev",
        connectionString: target.ownerConnectionString,
      });

      const relations = await client.query<{
        table_name: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(`
        SELECT n.nspname || '.' || c.relname AS table_name,
               c.relrowsecurity,
               c.relforcerowsecurity
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname IN ('public', 'staging')
           AND c.relkind IN ('r', 'p')
           AND NOT (n.nspname = 'public' AND c.relname = 'schema_migrations')
         ORDER BY 1
      `);
      const expectedRelations = BUSINESS_TABLES.map(({ schema, table }) => ({
        table_name: `${schema}.${table}`,
        relrowsecurity: true,
        relforcerowsecurity: true,
      })).sort((left, right) => left.table_name.localeCompare(right.table_name));
      assert(
        JSON.stringify(relations.rows) === JSON.stringify(expectedRelations),
        "Every business table must have row-level security enabled and forced.",
      );

      const policies = await client.query<{
        table_name: string;
        policyname: string;
        permissive: string;
        roles: string;
        cmd: string;
        qual: string | null;
        with_check: string | null;
      }>(`
        SELECT schemaname || '.' || tablename AS table_name,
               policyname,
               permissive,
               roles::text AS roles,
               cmd,
               qual,
               with_check
          FROM pg_catalog.pg_policies
         WHERE schemaname IN ('public', 'staging')
         ORDER BY 1, 2
      `);
      const expectedPolicyTables = BUSINESS_TABLES.map(
        ({ schema, table }) => `${schema}.${table}`,
      ).sort();
      assert(
        JSON.stringify(policies.rows.map((row) => row.table_name)) ===
          JSON.stringify(expectedPolicyTables),
        "Every business table must have exactly one row-level security policy.",
      );
      for (const policy of policies.rows) {
        assert(
          policy.policyname === "org_id_policy" &&
            policy.permissive === "PERMISSIVE" &&
            policy.cmd === "ALL" &&
            policy.roles === "{public}" &&
            policy.qual !== null &&
            policy.with_check !== null &&
            policy.qual === policy.with_check &&
            TENANT_POLICY_PATTERN.test(policy.qual),
          `${policy.table_name} must have one all-role org_id policy with identical USING and WITH CHECK predicates.`,
        );
      }

      const truncate = await client.query<{
        table_name: string;
        owner_truncate: boolean;
        connector_truncate: boolean;
        public_truncate: boolean;
      }>(`
        SELECT n.nspname || '.' || c.relname AS table_name,
               has_table_privilege(current_user, c.oid, 'TRUNCATE') AS owner_truncate,
               has_table_privilege('${CONNECTOR_ROLE}', c.oid, 'TRUNCATE') AS connector_truncate,
               has_table_privilege('public', c.oid, 'TRUNCATE') AS public_truncate
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE (n.nspname, c.relname) IN (${BUSINESS_TABLE_FILTER})
         ORDER BY 1
      `);
      assert(
        truncate.rows.length === BUSINESS_TABLES.length &&
          truncate.rows.every(
            (row) => !row.owner_truncate && !row.connector_truncate && !row.public_truncate,
          ),
        "TRUNCATE must be denied to the owner, the connector and PUBLIC on every business table.",
      );

      const reachableSecurityDefiner = await client.query<{ count: number }>(`
        SELECT count(*)::int AS count
          FROM pg_catalog.pg_proc p
          JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname IN ('public', 'staging')
           AND p.prosecdef
           AND has_function_privilege('${CONNECTOR_ROLE}', p.oid, 'EXECUTE')
      `);
      assert(
        reachableSecurityDefiner.rows[0]?.count === 0,
        "Connector can reach a SECURITY DEFINER function in public or staging.",
      );

      const reachableViews = await client.query<{ count: number }>(`
        SELECT count(*)::int AS count
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname IN ('public', 'staging')
           AND c.relkind = 'v'
           AND has_table_privilege('${CONNECTOR_ROLE}', c.oid, 'SELECT')
           AND NOT EXISTS (
             SELECT 1
               FROM unnest(coalesce(c.reloptions, ARRAY[]::text[])) AS option
              WHERE option ~* '^security_invoker=(true|on|1)$'
           )
      `);
      assert(
        reachableViews.rows[0]?.count === 0,
        "Connector can read a view that is not security_invoker.",
      );

      const reachableMaterializedViews = await client.query<{ count: number }>(`
        SELECT count(*)::int AS count
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname IN ('public', 'staging')
           AND c.relkind = 'm'
           AND has_table_privilege('${CONNECTOR_ROLE}', c.oid, 'SELECT')
      `);
      assert(
        reachableMaterializedViews.rows[0]?.count === 0,
        "Connector can read a materialized view in public or staging.",
      );

      const publicFunctionDefaults = await client.query<{ count: number }>(`
        SELECT count(*)::int AS count
          FROM pg_catalog.pg_default_acl d
          CROSS JOIN LATERAL aclexplode(d.defaclacl) AS a
         WHERE d.defaclobjtype = 'f'
           AND a.grantee = 0
           AND a.privilege_type = 'EXECUTE'
      `);
      assert(
        publicFunctionDefaults.rows[0]?.count === 0,
        "New functions still grant EXECUTE to PUBLIC by default.",
      );

      return `${BUSINESS_TABLES.length} business tables with RLS enabled and forced, one identical all-role policy each; TRUNCATE denied to owner, connector and PUBLIC; no reachable SECURITY DEFINER function, unsafe view, materialized view or PUBLIC function default`;
    }),
  );

  await check("Cloudflare Hyperdrive production origin", async () => {
    const raw = runCf(["hyperdrive", "get", bindings.hyperdriveId]);
    const parsed = parseCfJson<unknown>("Hyperdrive", raw);
    return validateHyperdriveConfig(parsed, {
      id: bindings.hyperdriveId,
      host: target.host,
      port: target.port,
      database: target.database,
    });
  });

  await check("Cloudflare D1 production auth migrations", async () => {
    const raw = runCf([
      "d1",
      "migrations",
      "list",
      bindings.authDatabaseId,
      "--dir",
      "migrations",
    ]);
    const pending = parseCfJson<unknown>("D1 migrations", raw);
    assert(Array.isArray(pending), "D1 migrations response was not a list.");
    if (pending.length > 0) {
      const labels = pending.map((entry) =>
        typeof entry === "string"
          ? entry
          : typeof entry === "object" && entry !== null && typeof (entry as { name?: unknown }).name === "string"
            ? (entry as { name: string }).name
            : "unknown",
      );
      throw new Error(`Unapplied D1 migration(s): ${labels.join(", ")}.`);
    }
    return `database ${bindings.authDatabaseId} has no unapplied migrations`;
  });

  await check("Cloudflare Worker secrets", async () => {
    let raw: string;
    try {
      raw = runCf(["workers", "secrets", "list", "--worker", bindings.workerName]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("does not exist")) {
        throw new Error(
          `Worker ${bindings.workerName} is not deployed yet, so its secrets cannot be checked. Deploy it, set the three secrets, then rerun this preflight.`,
        );
      }
      throw error;
    }
    const secrets = parseCfJson<unknown>("Worker secrets", raw);
    return `${bindings.workerName}: ${validateWorkerSecrets(secrets)}`;
  });

  const failed = results.filter((result) => !result.ok).length;
  console.log(`\n${results.length - failed} check(s) passed, ${failed} failed.`);
  return failed > 0 ? 1 : 0;
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (invokedPath === import.meta.url) {
  process.exitCode = await main();
}
