import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, inject, it } from "vitest";
import { DEMO_ORG_ID } from "../db/seed";
import { queryAsTenant } from "./helpers/sales-fixtures";

const directDatabaseUrl = inject("testDirectDatabaseUrl");

async function withDirectClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: directDatabaseUrl });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

describe("staging.flat_sales (demo company)", () => {
  it("holds the expected flat spreadsheet for 2026", async () => {
    const result = await queryAsTenant<{
      rows: number;
      orders: number;
      customers: number;
      product_values: number;
      categories: number;
      units: number;
      revenue: string;
      first_order: string;
      last_order: string;
      out_of_year: number;
    }>(
      env.HYPERDRIVE.connectionString,
      DEMO_ORG_ID,
      `SELECT count(*)::int AS rows,
              count(DISTINCT order_id)::int AS orders,
              count(DISTINCT customer_email)::int AS customers,
              count(DISTINCT product_name)::int AS product_values,
              count(DISTINCT product_category)::int AS categories,
              sum(quantity)::int AS units,
              round(sum(unit_price * quantity), 2)::text AS revenue,
              min(order_date)::text AS first_order,
              max(order_date)::text AS last_order,
              (count(*) FILTER (
                WHERE order_date < DATE '2026-01-01' OR order_date > DATE '2026-12-31'
              ))::int AS out_of_year
       FROM staging.flat_sales
       WHERE org_id = $1`,
      [DEMO_ORG_ID],
    );

    expect(result.rows[0]).toEqual({
      rows: 350,
      orders: 180,
      customers: 40,
      product_values: 26,
      categories: 8,
      units: 1576,
      revenue: "61426.35",
      first_order: "2026-01-05",
      last_order: "2026-12-20",
      out_of_year: 0,
    });
  });

  it("repeats one customer in two cities (the update anomaly)", async () => {
    const result = await queryAsTenant<{
      customer_name: string;
      customer_city: string;
      orders: number;
      first_order: string;
      last_order: string;
    }>(
      env.HYPERDRIVE.connectionString,
      DEMO_ORG_ID,
      `SELECT customer_name, customer_city,
              count(DISTINCT order_id)::int AS orders,
              min(order_date)::text AS first_order,
              max(order_date)::text AS last_order
       FROM staging.flat_sales
       WHERE org_id = $1 AND customer_email = $2
       GROUP BY customer_name, customer_city
       ORDER BY first_order`,
      [DEMO_ORG_ID, "maya.patel@example.com"],
    );

    expect(result.rows).toEqual([
      {
        customer_name: "Maya Patel",
        customer_city: "Columbus",
        orders: 2,
        first_order: "2026-01-19",
        last_order: "2026-02-28",
      },
      {
        customer_name: "Maya Patel",
        customer_city: "Denver",
        orders: 2,
        first_order: "2026-09-20",
        last_order: "2026-10-09",
      },
    ]);

    const drifted = await queryAsTenant<{ count: number }>(
      env.HYPERDRIVE.connectionString,
      DEMO_ORG_ID,
      `SELECT count(*)::int AS count
       FROM (
         SELECT customer_email
         FROM staging.flat_sales
         WHERE org_id = $1
         GROUP BY customer_email
         HAVING count(DISTINCT customer_city) > 1
       ) drifted`,
      [DEMO_ORG_ID],
    );
    expect(drifted.rows[0]?.count).toBe(1);
  });

  it("puts two products in one cell on three rows (the 1NF anomaly)", async () => {
    const multi = await queryAsTenant<{
      order_id: string;
      product_category: string;
      unit_price: string;
      quantity: number;
    }>(
      env.HYPERDRIVE.connectionString,
      DEMO_ORG_ID,
      `SELECT order_id, product_category, unit_price::text, quantity
       FROM staging.flat_sales
       WHERE org_id = $1 AND product_name = 'Desk Organizer, Pen Cup'
       ORDER BY order_id`,
      [DEMO_ORG_ID],
    );

    expect(multi.rows).toEqual([
      { order_id: "SO-2026-0031", product_category: "Office Supplies", unit_price: "18.00", quantity: 2 },
      { order_id: "SO-2026-0082", product_category: "Office Supplies", unit_price: "18.00", quantity: 2 },
      { order_id: "SO-2026-0143", product_category: "Office Supplies", unit_price: "18.00", quantity: 2 },
    ]);

    const combined = await queryAsTenant<{ revenue: string; components: string[] }>(
      env.HYPERDRIVE.connectionString,
      DEMO_ORG_ID,
      `SELECT round(sum(unit_price * quantity), 2)::text AS revenue,
              ARRAY(
                SELECT DISTINCT product_name
                FROM staging.flat_sales
                WHERE org_id = $1 AND product_name IN ('Desk Organizer', 'Pen Cup')
                ORDER BY product_name
              ) AS components
       FROM staging.flat_sales
       WHERE org_id = $1 AND product_name = 'Desk Organizer, Pen Cup'`,
      [DEMO_ORG_ID],
    );
    expect(combined.rows[0]).toEqual({
      revenue: "108.00",
      components: ["Desk Organizer", "Pen Cup"],
    });
  });

  it("loses a customer and a product when their only order is deleted (the delete anomaly)", async () => {
    await withDirectClient(async (client) => {
      await client.query("BEGIN");
      try {
        const elenaBefore = await client.query<{ row_count: number; order_id: string | null }>(
          `SELECT count(*)::int AS row_count, min(order_id) AS order_id
           FROM staging.flat_sales
           WHERE org_id = $1 AND customer_email = $2`,
          [DEMO_ORG_ID, "elena.vasquez@example.com"],
        );
        expect(elenaBefore.rows[0]).toEqual({ row_count: 1, order_id: "SO-2026-0179" });

        await client.query(
          "DELETE FROM staging.flat_sales WHERE org_id = $1 AND order_id = $2",
          [DEMO_ORG_ID, "SO-2026-0179"],
        );
        const elenaAfter = await client.query<{ row_count: number }>(
          `SELECT count(*)::int AS row_count
           FROM staging.flat_sales
           WHERE org_id = $1 AND customer_email = $2`,
          [DEMO_ORG_ID, "elena.vasquez@example.com"],
        );
        expect(elenaAfter.rows[0]?.row_count).toBe(0);

        const lanternBefore = await client.query<{ row_count: number; order_id: string | null }>(
          `SELECT count(*)::int AS row_count, min(order_id) AS order_id
           FROM staging.flat_sales
           WHERE org_id = $1 AND product_name = $2`,
          [DEMO_ORG_ID, "Portable Camp Lantern"],
        );
        expect(lanternBefore.rows[0]).toEqual({ row_count: 1, order_id: "SO-2026-0180" });

        await client.query(
          "DELETE FROM staging.flat_sales WHERE org_id = $1 AND order_id = $2",
          [DEMO_ORG_ID, "SO-2026-0180"],
        );
        const lanternAfter = await client.query<{ row_count: number }>(
          `SELECT count(*)::int AS row_count
           FROM staging.flat_sales
           WHERE org_id = $1 AND product_name = $2`,
          [DEMO_ORG_ID, "Portable Camp Lantern"],
        );
        expect(lanternAfter.rows[0]?.row_count).toBe(0);
      } finally {
        await client.query("ROLLBACK");
      }

      const restored = await client.query<{ row_count: number }>(
        "SELECT count(*)::int AS row_count FROM staging.flat_sales WHERE org_id = $1",
        [DEMO_ORG_ID],
      );
      expect(restored.rows[0]?.row_count).toBe(350);
    });
  });

  it("enforces NOT NULL and CHECK constraints on the flat table", async () => {
    await withDirectClient(async (client) => {
      const org = `org_test_constraints_${crypto.randomUUID()}`;
      const insertSql = `INSERT INTO staging.flat_sales
        (org_id, order_id, order_date, customer_name, customer_email, customer_city,
         product_name, product_category, unit_price, quantity)
        VALUES ($1, 'SO-TEST-0001', DATE '2026-05-01', 'Test Customer', 'test@example.com',
                $2, 'Sticky Note Set', 'Office Supplies', $3, $4)`;

      await expect(
        client.query(insertSql, [org, "Austin", 6.25, 0]),
      ).rejects.toThrow(/flat_sales_quantity_check/);
      await expect(
        client.query(insertSql, [org, "Austin", -1, 1]),
      ).rejects.toThrow(/flat_sales_unit_price_check/);
      await expect(
        client.query(insertSql, [org, null, 6.25, 1]),
      ).rejects.toThrow(/null value in column "customer_city"/);

      const count = await client.query<{ row_count: number }>(
        "SELECT count(*)::int AS row_count FROM staging.flat_sales WHERE org_id = $1",
        [org],
      );
      expect(count.rows[0]?.row_count).toBe(0);
    });
  });
});
