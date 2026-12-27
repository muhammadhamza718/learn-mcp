import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { checkDatabase, createDatabaseClient, queryDatabase } from "../src/db";
import { TEST_BRANCH_MARKER } from "./constants";

describe("Neon Postgres database client", () => {
  it("reports the database name and server time from the real database", async () => {
    const health = await checkDatabase(env.DATABASE_URL);
    expect(health.database).toBe("neondb");
    expect(health.serverTime).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
  });

  it("points the Worker's DATABASE_URL at the dedicated test branch", async () => {
    const result = await queryDatabase<{ run_id: string }>(
      env.DATABASE_URL,
      "SELECT run_id FROM test_fixtures.run_marker",
    );
    expect(result.rows.map((row) => row.run_id)).toEqual([TEST_BRANCH_MARKER]);
  });

  it("passes query parameters separately from the SQL text", async () => {
    const result = await queryDatabase<{ doubled: number }>(
      env.DATABASE_URL,
      "SELECT $1::int * 2 AS doubled",
      [21],
    );
    expect(result.rows[0]?.doubled).toBe(42);
  });

  it("refuses to create a client without a connection string", () => {
    expect(() => createDatabaseClient("")).toThrow(/DATABASE_URL is not configured/);
  });
});
