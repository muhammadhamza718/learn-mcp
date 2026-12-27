import { Client, type QueryResult, type QueryResultRow } from "pg";
import { safeErrorDetails } from "./tool-result";

const CONNECT_TIMEOUT_MS = 10_000;
const READ_ONLY_STATEMENT_TIMEOUT = "10s";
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
 * A fresh Client is created per request: a Worker must not keep request-scoped
 * I/O alive between requests. The error listener prevents a dropped connection
 * from surfacing as an unhandled error and logs only safe metadata.
 */
export function createDatabaseClient(connectionString: string): Client {
  if (!connectionString) {
    throw new Error("DATABASE_URL is not configured for this Worker.");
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
 * fresh pooled client and a bounded statement timeout; the transaction always
 * rolls back and the client always closes.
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
    if (inTransaction) {
      await client.query("ROLLBACK").catch((error: unknown) => {
        console.error(
          JSON.stringify({ event: "neon_rollback_error", ...safeErrorDetails(error) }),
        );
      });
    }
    await closeDatabaseClient(client);
  }
}

export async function checkDatabase(connectionString: string): Promise<{
  database: string;
  serverTime: string;
}> {
  const result = await queryDatabase<{ database: string; server_time: string }>(
    connectionString,
    "SELECT current_database() AS database, now()::text AS server_time",
  );
  const row = result.rows[0];
  if (!row) throw new Error("Database health query returned no row.");
  return { database: row.database, serverTime: row.server_time };
}
