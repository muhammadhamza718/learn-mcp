import { Client } from "pg";
import { assertConnectedDatabaseBranch, assertSafeDatabaseBranch } from "../db/branch-guard.ts";
import { configureSessionTimeouts } from "../db/session.ts";

const ROLE_NAME = "mcp_connector";
const CONNECTOR_URL_ENV = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";

/**
 * Sets the connector role's password from the password already present in the
 * git-ignored connector connection string, then verifies the login. Neither the
 * password nor any connection string is logged.
 */
function readOption(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === flag) return args[i + 1];
    if (arg?.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return undefined;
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

function endpointOf(url: URL): string {
  const host = url.hostname.replace("-pooler.", ".");
  return `${host}:${url.port || "5432"}`;
}

function describeConnectionError(error: unknown): string {
  const code = (error as { code?: string }).code ?? (error instanceof Error ? error.name : "unknown");
  return `Could not connect to the database (${code}). Check the env file and try again.`;
}

const args = process.argv.slice(2);
const testMode = args.includes("--test");
const allowBranch = readOption(args, "--allow-branch");
const mode = testMode ? "test" : "dev";
const ownerUrlName = testMode ? "TEST_DATABASE_URL_UNPOOLED" : "DATABASE_URL_UNPOOLED";
const ownerConnectionString = process.env[ownerUrlName];
const connectorConnectionString = process.env[CONNECTOR_URL_ENV];

async function main(): Promise<void> {
  const scriptName = testMode ? "db:role:password:test" : "db:role:password";
  if (!ownerConnectionString) {
    console.error(`Missing ${ownerUrlName}. Run this script through "npm run ${scriptName}", which loads the right env file.`);
    process.exitCode = 1;
    return;
  }
  if (!connectorConnectionString) {
    console.error(
      `Missing ${CONNECTOR_URL_ENV}. Add the connector connection string to the env file loaded by "npm run ${scriptName}".`,
    );
    process.exitCode = 1;
    return;
  }

  let ownerUrl: URL;
  let connectorUrl: URL;
  try {
    ownerUrl = parsePostgresUrl(ownerConnectionString, ownerUrlName);
    connectorUrl = parsePostgresUrl(connectorConnectionString, CONNECTOR_URL_ENV);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Invalid database URL.");
    process.exitCode = 1;
    return;
  }

  if (connectorUrl.username !== ROLE_NAME) {
    console.error(`${CONNECTOR_URL_ENV} must connect as ${ROLE_NAME}.`);
    process.exitCode = 1;
    return;
  }
  const password = decodeURIComponent(connectorUrl.password);
  if (!password || password === "PASTE-PASSWORD-HERE" || password.length < 16) {
    console.error(`${CONNECTOR_URL_ENV} needs a random password of at least 16 characters for ${ROLE_NAME}.`);
    process.exitCode = 1;
    return;
  }
  if (endpointOf(ownerUrl) !== endpointOf(connectorUrl)) {
    console.error(`${ownerUrlName} and ${CONNECTOR_URL_ENV} point at different branches.`);
    process.exitCode = 1;
    return;
  }
  if (ownerUrl.pathname !== connectorUrl.pathname) {
    console.error(`${ownerUrlName} and ${CONNECTOR_URL_ENV} point at different databases.`);
    process.exitCode = 1;
    return;
  }

  try {
    assertSafeDatabaseBranch({ env: process.env, mode, allowBranch });
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Unsafe database branch.");
    process.exitCode = 1;
    return;
  }

  const ownerClient = new Client({ connectionString: ownerConnectionString });
  ownerClient.on("error", () => undefined);
  let ownerConnected = false;
  try {
    try {
      await ownerClient.connect();
      ownerConnected = true;
    } catch (error) {
      console.error(describeConnectionError(error));
      process.exitCode = 1;
      return;
    }

    await configureSessionTimeouts(ownerClient);
    const branch = await assertConnectedDatabaseBranch(ownerClient, {
      env: process.env,
      mode,
      allowBranch,
      connectionString: ownerConnectionString,
    });

    const role = await ownerClient.query<{
      rolsuper: boolean;
      rolcanlogin: boolean;
      rolcreatedb: boolean;
      rolcreaterole: boolean;
      rolreplication: boolean;
      rolbypassrls: boolean;
    }>(
      `SELECT rolsuper, rolcanlogin, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
         FROM pg_catalog.pg_roles
        WHERE rolname = $1`,
      [ROLE_NAME],
    );
    const attributes = role.rows[0];
    if (!attributes) {
      console.error(`Role ${ROLE_NAME} does not exist. Run the database migrations first.`);
      process.exitCode = 1;
      return;
    }
    if (
      attributes.rolsuper ||
      !attributes.rolcanlogin ||
      attributes.rolcreatedb ||
      attributes.rolcreaterole ||
      attributes.rolreplication ||
      attributes.rolbypassrls
    ) {
      console.error(`Role ${ROLE_NAME} has unsafe attributes. Re-run the connector role migration before setting its password.`);
      process.exitCode = 1;
      return;
    }

    const superuserMembership = await ownerClient.query<{ count: number }>(
      `SELECT count(*)::int AS count
         FROM pg_catalog.pg_auth_members g
         JOIN pg_catalog.pg_roles granted ON granted.oid = g.roleid
         JOIN pg_catalog.pg_roles member ON member.oid = g.member
        WHERE granted.rolname = 'neon_superuser'
          AND member.rolname = $1`,
      [ROLE_NAME],
    );
    if ((superuserMembership.rows[0]?.count ?? 0) > 0) {
      console.error(`Role ${ROLE_NAME} is a member of neon_superuser and would inherit BYPASSRLS. Recreate it with the migration.`);
      process.exitCode = 1;
      return;
    }

    await ownerClient.query("BEGIN");
    try {
      await ownerClient.query("SELECT set_config('mcp.connector_password', $1, true)", [password]);
      await ownerClient.query(
        `DO $$
         BEGIN
           EXECUTE format(
             'ALTER ROLE mcp_connector WITH PASSWORD %L',
             current_setting('mcp.connector_password')
           );
         END
         $$;`,
      );
      await ownerClient.query("COMMIT");
    } catch (error) {
      await ownerClient.query("ROLLBACK").catch(() => undefined);
      const code = (error as { code?: string }).code ?? (error instanceof Error ? error.name : "unknown");
      console.error(`Could not set the connector role password (${code}).`);
      process.exitCode = 1;
      return;
    }

    const connectorClient = new Client({ connectionString: connectorConnectionString });
    connectorClient.on("error", () => undefined);
    let connectorConnected = false;
    try {
      try {
        await connectorClient.connect();
        connectorConnected = true;
      } catch (error) {
        console.error(`Connector login failed: ${describeConnectionError(error)}`);
        process.exitCode = 1;
        return;
      }
      await configureSessionTimeouts(connectorClient);
      await assertConnectedDatabaseBranch(connectorClient, {
        env: process.env,
        mode,
        allowBranch,
        connectionString: connectorConnectionString,
      });
      const identity = await connectorClient.query<{ role: string; bypassrls: boolean }>(
        `SELECT current_user AS role,
                (SELECT rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = current_user) AS bypassrls`,
      );
      const row = identity.rows[0];
      if (row?.role !== ROLE_NAME || row.bypassrls !== false) {
        console.error(`Connector login verified as an unexpected role or with BYPASSRLS. Check the role and migration.`);
        process.exitCode = 1;
        return;
      }
      console.log(`Role ${ROLE_NAME} password updated and login verified on branch "${branch}".`);
    } finally {
      if (connectorConnected) await connectorClient.end().catch(() => undefined);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Could not update the connector role password.");
    process.exitCode = 1;
  } finally {
    if (ownerConnected) await ownerClient.end().catch(() => undefined);
  }
}

await main();
