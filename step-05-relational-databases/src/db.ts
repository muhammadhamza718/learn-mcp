import { Client, type QueryResult, type QueryResultRow } from "pg";

/**
 * A fresh Client is created per request: a Worker must not keep request-scoped
 * I/O alive between requests. The error listener prevents a dropped connection
 * from surfacing as an unhandled error and crashing the request.
 */
export function createDatabaseClient(connectionString: string): Client {
  if (!connectionString) {
    throw new Error("DATABASE_URL is not configured for this Worker.");
  }
  const client = new Client({ connectionString });
  client.on("error", (error) => {
    console.error("Neon Postgres client error:", error.message);
  });
  return client;
}

export async function queryDatabase<T extends QueryResultRow>(
  connectionString: string,
  text: string,
  params: unknown[] = [],
): Promise<QueryResult<T>> {
  const client = createDatabaseClient(connectionString);
  await client.connect();
  try {
    return await client.query<T>(text, params);
  } finally {
    await client.end().catch((error: unknown) => {
      console.error(
        "Neon Postgres client close error:",
        error instanceof Error ? error.message : String(error),
      );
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
