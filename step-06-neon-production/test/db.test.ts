import { env } from "cloudflare:workers";
import { describe, expect, inject, it } from "vitest";
import {
  checkDatabase,
  createDatabaseClient,
  forTenant,
  queryDatabase,
} from "../src/db";
import worker from "../src/index";
import { cleanupCompanyRows, withDirectClient } from "./helpers/sales-fixtures";

const testBranchId = inject("testBranchId");
const directDatabaseUrl = inject("testDirectDatabaseUrl");

// Locally, env.HYPERDRIVE.connectionString is the direct test-branch URL from
// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE. These tests cover
// the worker-side client and local binding, not Cloudflare's deployed Hyperdrive
// proxy; only a deployed smoke test proves the proxy, pooling and TLS path.
describe("Neon Postgres database client", () => {
  it("uses the local Hyperdrive binding string as the connector role on the test branch", async () => {
    const url = new URL(env.HYPERDRIVE.connectionString);
    expect(url.protocol === "postgres:" || url.protocol === "postgresql:").toBe(true);
    expect(url.username).toBe("mcp_connector");
    expect(url.password).not.toBe("");

    const result = await queryDatabase<{
      role: string;
      branch_id: string;
      database: string;
    }>(
      env.HYPERDRIVE.connectionString,
      `SELECT current_user AS role,
              current_setting('neon.branch_id', true) AS branch_id,
              current_database() AS database`,
    );
    expect(result.rows).toEqual([
      { role: "mcp_connector", branch_id: testBranchId, database: "neondb" },
    ]);
  });

  it("reports the database name, connector role and server time", async () => {
    const health = await checkDatabase(env.HYPERDRIVE.connectionString);
    expect(health.database).toBe("neondb");
    expect(health.role).toBe("mcp_connector");
    expect(health.serverTime).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
  });

  it("serves /health in the Worker using the local Hyperdrive binding string", async () => {
    const ctx = {
      waitUntil() {},
      passThroughOnException() {},
    } as unknown as ExecutionContext;
    const response = await worker.fetch(
      new Request("https://learn-mcp-step-06.workers.dev/health"),
      env,
      ctx,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      ok: boolean;
      database: { database: string; role: string; serverTime: string };
    };
    expect(body.ok).toBe(true);
    expect(body.database.database).toBe("neondb");
    expect(body.database.role).toBe("mcp_connector");
    expect(body.database.serverTime).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
  });

  it("passes query parameters separately from the SQL text", async () => {
    const result = await queryDatabase<{ doubled: number }>(
      env.HYPERDRIVE.connectionString,
      "SELECT $1::int * 2 AS doubled",
      [21],
    );
    expect(result.rows[0]?.doubled).toBe(42);
  });

  it("refuses to create a client without a connection string", () => {
    expect(() => createDatabaseClient("")).toThrow(/HYPERDRIVE binding/);
  });

  it("commits a write in a bounded tenant transaction and closes its client", async () => {
    const orgId = `org_test_write_commit_${crypto.randomUUID()}`;
    let closedClient: Awaited<ReturnType<typeof createDatabaseClient>> | undefined;
    try {
      const settings = await forTenant(
        orgId,
        env.HYPERDRIVE.connectionString,
        async (client) => {
          const result = await client.query<{
            isolation: string;
            read_only: string;
            statement_timeout: string;
            tenant_id: string;
          }>(
            `SELECT current_setting('transaction_isolation') AS isolation,
                    current_setting('transaction_read_only') AS read_only,
                    current_setting('statement_timeout') AS statement_timeout,
                    current_setting('app.tenant_id', true) AS tenant_id`,
          );
          await client.query(
            "INSERT INTO public.categories (org_id, category_name) VALUES ($1, $2)",
            [orgId, "Committed Test Category"],
          );
          closedClient = client;
          return result.rows[0];
        },
      );

      expect(settings).toEqual({
        isolation: "read committed",
        read_only: "off",
        statement_timeout: "10s",
        tenant_id: orgId,
      });
      expect(closedClient).toBeDefined();
      await expect(closedClient!.query("SELECT 1")).rejects.toThrow();

      await withDirectClient(directDatabaseUrl, async (client) => {
        const saved = await client.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM public.categories WHERE org_id = $1",
          [orgId],
        );
        expect(saved.rows[0]?.count).toBe(1);
      });
    } finally {
      await withDirectClient(directDatabaseUrl, (client) => cleanupCompanyRows(client, orgId));
    }
  });

  it("rolls back the whole write transaction when its callback throws", async () => {
    const orgId = `org_test_write_rollback_${crypto.randomUUID()}`;
    try {
      await expect(
        forTenant(orgId, env.HYPERDRIVE.connectionString, async (client) => {
          await client.query(
            "INSERT INTO public.categories (org_id, category_name) VALUES ($1, $2)",
            [orgId, "Rolled Back Test Category"],
          );
          throw new Error("rollback probe");
        }),
      ).rejects.toThrow("rollback probe");

      await withDirectClient(directDatabaseUrl, async (client) => {
        const saved = await client.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM public.categories WHERE org_id = $1",
          [orgId],
        );
        expect(saved.rows[0]?.count).toBe(0);
      });
    } finally {
      await withDirectClient(directDatabaseUrl, (client) => cleanupCompanyRows(client, orgId));
    }
  });
});
