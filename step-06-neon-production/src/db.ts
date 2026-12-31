import { Client, type QueryResult, type QueryResultRow } from "pg";
import { safeErrorDetails } from "./tool-result";
import { identityFromAuthInfo } from "./request-identity";

const CONNECT_TIMEOUT_MS = 10_000;
const READ_ONLY_STATEMENT_TIMEOUT = "10s";
const WRITE_STATEMENT_TIMEOUT = "10s";
const closingClients = new WeakSet<Client>();

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}

function isExpectedShutdownMessage(message: string): boolean {
  // pg-cloudflare can emit this while its read loop unwinds after end().
  return message === "This socket has been closed.";
}

/**
 * A fresh Client is created per request: Hyperdrive keeps the upstream Neon
 * pool warm, while a Worker must not keep request-scoped I/O alive between
 * requests. The error listener prevents a dropped connection from surfacing as
 * an unhandled error and logs only safe metadata.
 */
export function createDatabaseClient(connectionString: string): Client {
  if (!connectionString) {
    throw new Error(
      "Database connection string is not configured for this Worker. Check the HYPERDRIVE binding.",
    );
  }
  const client = new Client({ connectionString, connectionTimeoutMillis: CONNECT_TIMEOUT_MS });
  client.on("error", (error) => {
    const message = errorMessage(error);
    if (closingClients.has(client) && isExpectedShutdownMessage(message)) return;
    console.error(JSON.stringify({ event: "neon_client_error", ...safeErrorDetails(error) }));
  });
  return client;
}

async function closeDatabaseClient(client: Client): Promise<void> {
  closingClients.add(client);
  await client.end().catch((error: unknown) => {
    const message = errorMessage(error);
    if (isExpectedShutdownMessage(message)) return;
    console.error(JSON.stringify({ event: "neon_client_close_error", ...safeErrorDetails(error) }));
  });
}

async function rollbackQuietly(client: Client): Promise<void> {
  await client.query("ROLLBACK").catch((error: unknown) => {
    console.error(JSON.stringify({ event: "neon_rollback_error", ...safeErrorDetails(error) }));
  });
}

export async function queryDatabase<T extends QueryResultRow>(
  connectionString: string,
  text: string,
  params: unknown[] = [],
): Promise<QueryResult<T>> {
  const client = createDatabaseClient(connectionString);
  try {
    await client.connect();
    return await client.query<T>(text, params);
  } finally {
    await closeDatabaseClient(client);
  }
}

/**
 * Runs read-only work in one repeatable-read snapshot. Every tool call gets a
 * fresh client through Hyperdrive in deployed Workers (local cf dev/Vitest can
 * inject a direct connection string instead) and a bounded statement timeout;
 * the transaction always rolls back and the client always closes.
 */
export async function withReadOnlyDatabase<T>(
  connectionString: string,
  run: (client: Client) => Promise<T>,
): Promise<T> {
  const client = createDatabaseClient(connectionString);
  let inTransaction = false;
  try {
    await client.connect();
    await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    inTransaction = true;
    await client.query(`SET LOCAL statement_timeout = '${READ_ONLY_STATEMENT_TIMEOUT}'`);
    return await run(client);
  } finally {
    if (inTransaction) await rollbackQuietly(client);
    await closeDatabaseClient(client);
  }
}

/**
 * Runs a write in one transaction and commits only after the callback returns.
 * Any thrown error rolls back the whole transaction. The callback must
 * validate its result before returning so a post-commit error cannot report
 * failure for work that was already saved.
 */
export async function withWriteDatabase<T>(
  connectionString: string,
  run: (client: Client) => Promise<T>,
): Promise<T> {
  const client = createDatabaseClient(connectionString);
  let inTransaction = false;
  try {
    await client.connect();
    await client.query("BEGIN");
    inTransaction = true;
    await client.query(`SET LOCAL statement_timeout = '${WRITE_STATEMENT_TIMEOUT}'`);
    const result = await run(client);
    await client.query("COMMIT");
    inTransaction = false;
    return result;
  } catch (error) {
    if (inTransaction) await rollbackQuietly(client);
    throw error;
  } finally {
    await closeDatabaseClient(client);
  }
}

/**
 * Runs a callback in one transaction with the company set as the
 * transaction-local `app.tenant_id` setting.
 *
 * The orgId comes from the verified MCP token (through salesAccess and
 * identityFromAuthInfo), never from tool arguments. set_config(..., $1, true)
 * receives the company as a bind parameter and is local to this transaction,
 * so a pooled connection cannot carry one request's company into the next.
 *
 * Read-only tools pass `{ readOnly: true }` for a consistent repeatable-read
 * snapshot; write tools use the default read-write transaction. Every business
 * tool must use this helper instead of querying business tables directly.
 */
export async function forTenant<T>(
  orgId: string,
  connectionString: string,
  run: (client: Client) => Promise<T>,
  options: { readOnly?: boolean } = {},
): Promise<T> {
  if (!orgId) throw new Error("A verified company ID is required for a tenant query.");
  const client = createDatabaseClient(connectionString);
  let inTransaction = false;
  try {
    await client.connect();
    await client.query(
      options.readOnly === true
        ? "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"
        : "BEGIN",
    );
    inTransaction = true;
    await client.query(
      `SET LOCAL statement_timeout = '${options.readOnly === true ? READ_ONLY_STATEMENT_TIMEOUT : WRITE_STATEMENT_TIMEOUT}'`,
    );
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await run(client);
    await client.query("COMMIT");
    inTransaction = false;
    return result;
  } catch (error) {
    if (inTransaction) await rollbackQuietly(client);
    throw error;
  } finally {
    await closeDatabaseClient(client);
  }
}

/**
 * Convenience: resolves orgId from the MCP auth info and runs the
 * callback in a tenant-scoped transaction. Intended for use inside
 * MCP tool handlers where `ctx.http?.authInfo` is available.
 */
export async function forTenantFromAuth<T>(
  authInfo: import("@modelcontextprotocol/server").AuthInfo,
  connectionString: string,
  run: (client: Client, orgId: string) => Promise<T>
): Promise<T> {
  const identity = identityFromAuthInfo(authInfo);
  return forTenant(identity.orgId, connectionString, async (client) =>
    run(client, identity.orgId)
  );
}

export async function checkDatabase(connectionString: string): Promise<{
  database: string;
  role: string;
  serverTime: string;
}> {
  const result = await queryDatabase<{
    database: string;
    role: string;
    server_time: string;
  }>(
    connectionString,
    "SELECT current_database() AS database, current_user AS role, now()::text AS server_time",
  );
  const row = result.rows[0];
  if (!row) throw new Error("Database health query returned no row.");
  return { database: row.database, role: row.role, serverTime: row.server_time };
}
