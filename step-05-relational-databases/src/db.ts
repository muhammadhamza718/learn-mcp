import { Client, type QueryResult, type QueryResultRow } from "pg";

const CONNECT_TIMEOUT_MS = 10_000;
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
 * from surfacing as an unhandled error and crashing the request.
 */
export function createDatabaseClient(connectionString: string): Client {
  if (!connectionString) {
    throw new Error("DATABASE_URL is not configured for this Worker.");
  }
  const client = new Client({ connectionString, connectionTimeoutMillis: CONNECT_TIMEOUT_MS });
  client.on("error", (error) => {
    const message = errorMessage(error);
    if (closingClients.has(client) && isExpectedShutdownMessage(message)) return;
    console.error("Neon Postgres client error:", message);
  });
  return client;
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
    closingClients.add(client);
    await client.end().catch((error: unknown) => {
      const message = errorMessage(error);
      if (isExpectedShutdownMessage(message)) return;
      console.error("Neon Postgres client close error:", message);
    });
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
