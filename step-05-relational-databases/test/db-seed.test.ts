import { Client } from "pg";
import { describe, expect, inject, it } from "vitest";
import { DEMO_ORG_ID, seedCompanyFromDemo, validateTargetOrgId } from "../db/seed";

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

const expectedCounts = {
  flat_sales: 350,
  customers: 40,
  categories: 8,
  products: 25,
  orders: 180,
  order_items: 353,
};

async function tableCounts(client: Client, orgId: string) {
  const result = await client.query<(typeof expectedCounts)>(
    `SELECT (SELECT count(*)::int FROM staging.flat_sales WHERE org_id = $1) AS flat_sales,
            (SELECT count(*)::int FROM public.customers WHERE org_id = $1) AS customers,
            (SELECT count(*)::int FROM public.categories WHERE org_id = $1) AS categories,
            (SELECT count(*)::int FROM public.products WHERE org_id = $1) AS products,
            (SELECT count(*)::int FROM public.orders WHERE org_id = $1) AS orders,
            (SELECT count(*)::int FROM public.order_items WHERE org_id = $1) AS order_items`,
    [orgId],
  );
  return result.rows[0];
}

// Each query reads one table through its natural keys (no generated IDs),
// so the demo company and the target company can be compared row for row.
const comparableTables: Array<{ table: string; sql: string }> = [
  {
    table: "staging.flat_sales",
    sql: `SELECT order_id, order_date::text, customer_name, customer_email, customer_city,
                 product_name, product_category, unit_price::text, quantity
          FROM staging.flat_sales WHERE org_id = $1`,
  },
  {
    table: "public.customers",
    sql: `SELECT customer_name, customer_email, customer_city
          FROM public.customers WHERE org_id = $1`,
  },
  {
    table: "public.categories",
    sql: `SELECT category_name FROM public.categories WHERE org_id = $1`,
  },
  {
    table: "public.products",
    sql: `SELECT p.product_name, c.category_name, p.unit_price::text
          FROM public.products p
          JOIN public.categories c
            ON c.org_id = p.org_id AND c.category_id = p.category_id
          WHERE p.org_id = $1`,
  },
  {
    table: "public.orders",
    sql: `SELECT o.order_id, o.order_date::text, c.customer_email
          FROM public.orders o
          JOIN public.customers c
            ON c.org_id = o.org_id AND c.customer_id = o.customer_id
          WHERE o.org_id = $1`,
  },
  {
    table: "public.order_items",
    sql: `SELECT oi.order_id, p.product_name, oi.quantity, oi.unit_price::text
          FROM public.order_items oi
          JOIN public.products p
            ON p.org_id = oi.org_id AND p.product_id = oi.product_id
          WHERE oi.org_id = $1`,
  },
];

async function symmetricDiff(
  client: Client,
  sql: string,
  demoOrgId: string,
  targetOrgId: string,
): Promise<{ only_demo: number; only_target: number }> {
  const targetSql = sql.replaceAll("$1", "$2");
  const result = await client.query<{ only_demo: number; only_target: number }>(
    `WITH demo AS (${sql}), target AS (${targetSql})
     SELECT (SELECT count(*)::int FROM (SELECT * FROM demo EXCEPT ALL SELECT * FROM target) d) AS only_demo,
            (SELECT count(*)::int FROM (SELECT * FROM target EXCEPT ALL SELECT * FROM demo) d) AS only_target`,
    [demoOrgId, targetOrgId],
  );
  if (!result.rows[0]) throw new Error("Symmetric diff returned no row.");
  return result.rows[0];
}

async function cleanupTarget(client: Client, targetOrgId: string): Promise<void> {
  // Children before parents so the composite foreign keys stay satisfied.
  await client.query("DELETE FROM public.order_items WHERE org_id = $1", [targetOrgId]);
  await client.query("DELETE FROM public.orders WHERE org_id = $1", [targetOrgId]);
  await client.query("DELETE FROM public.products WHERE org_id = $1", [targetOrgId]);
  await client.query("DELETE FROM public.customers WHERE org_id = $1", [targetOrgId]);
  await client.query("DELETE FROM public.categories WHERE org_id = $1", [targetOrgId]);
  await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [targetOrgId]);
}

describe("seedCompanyFromDemo", () => {
  it("copies flat sales and all five normalized tables, is idempotent, and cleans up", async () => {
    const targetOrg = `org_test_seed_${crypto.randomUUID()}`;
    let cleaned = false;

    await withDirectClient(async (client) => {
      try {
        // Stale leftovers for the target org in every table must not be
        // overwritten without explicit replacement, and must be replaced (not
        // duplicated) when replacement is requested.
        await client.query(
          `INSERT INTO staging.flat_sales
             (org_id, order_id, order_date, customer_name, customer_email, customer_city,
              product_name, product_category, unit_price, quantity)
           VALUES ($1, 'SO-STALE-0001', DATE '2026-01-01', 'Stale Row', 'stale@example.com',
                   'Austin', 'Sticky Note Set', 'Office Supplies', 6.25, 1)`,
          [targetOrg],
        );
        const staleCategory = await client.query<{ id: string }>(
          `INSERT INTO public.categories (org_id, category_name)
           VALUES ($1, 'Stale Category')
           RETURNING category_id::text AS id`,
          [targetOrg],
        );
        const staleCustomer = await client.query<{ id: string }>(
          `INSERT INTO public.customers (org_id, customer_name, customer_email, customer_city)
           VALUES ($1, 'Stale Row', 'stale@example.com', 'Austin')
           RETURNING customer_id::text AS id`,
          [targetOrg],
        );
        const staleProduct = await client.query<{ id: string }>(
          `INSERT INTO public.products (org_id, product_name, category_id, unit_price)
           VALUES ($1, 'Stale Product', $2, 6.25)
           RETURNING product_id::text AS id`,
          [targetOrg, staleCategory.rows[0]?.id],
        );
        await client.query(
          `INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
           VALUES ($1, 'SO-STALE-0001', DATE '2026-01-01', $2)`,
          [targetOrg, staleCustomer.rows[0]?.id],
        );
        await client.query(
          `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
           VALUES ($1, 'SO-STALE-0001', $2, 1, 6.25)`,
          [targetOrg, staleProduct.rows[0]?.id],
        );

        const expectedResult = {
          targetOrgId: targetOrg,
          flatSalesRowsCopied: 350,
          customersCopied: 40,
          categoriesCopied: 8,
          productsCopied: 25,
          ordersCopied: 180,
          orderItemsCopied: 353,
        };
        await expect(seedCompanyFromDemo(client, targetOrg)).rejects.toThrow(/already has 6 row/);
        expect(await tableCounts(client, targetOrg)).toEqual({
          flat_sales: 1,
          customers: 1,
          categories: 1,
          products: 1,
          orders: 1,
          order_items: 1,
        });

        const first = await seedCompanyFromDemo(client, targetOrg, { replace: true });
        expect(first).toEqual(expectedResult);

        const stale = await client.query<Record<string, number>>(
          `SELECT (SELECT count(*)::int FROM staging.flat_sales
                   WHERE org_id = $1 AND order_id = 'SO-STALE-0001') AS flat_sales,
                  (SELECT count(*)::int FROM public.customers
                   WHERE org_id = $1 AND customer_email = 'stale@example.com') AS customers,
                  (SELECT count(*)::int FROM public.categories
                   WHERE org_id = $1 AND category_name = 'Stale Category') AS categories,
                  (SELECT count(*)::int FROM public.products
                   WHERE org_id = $1 AND product_name = 'Stale Product') AS products,
                  (SELECT count(*)::int FROM public.orders
                   WHERE org_id = $1 AND order_id = 'SO-STALE-0001') AS orders,
                  (SELECT count(*)::int FROM public.order_items
                   WHERE org_id = $1 AND order_id = 'SO-STALE-0001') AS order_items`,
          [targetOrg],
        );
        expect(stale.rows[0]).toEqual({
          flat_sales: 0,
          customers: 0,
          categories: 0,
          products: 0,
          orders: 0,
          order_items: 0,
        });
        expect(await tableCounts(client, targetOrg)).toEqual(expectedCounts);
        expect(await tableCounts(client, DEMO_ORG_ID)).toEqual(expectedCounts);

        for (const { table, sql } of comparableTables) {
          expect(await symmetricDiff(client, sql, DEMO_ORG_ID, targetOrg), table).toEqual({
            only_demo: 0,
            only_target: 0,
          });
        }

        const maya = await client.query<{ customer_name: string; customer_city: string }>(
          `SELECT customer_name, customer_city
           FROM public.customers
           WHERE org_id = $1 AND customer_email = 'maya.patel@example.com'`,
          [targetOrg],
        );
        expect(maya.rows).toEqual([{ customer_name: "Maya Patel", customer_city: "Denver" }]);

        // A second run without --replace is refused; with --replace it leaves
        // the same exact copy, not duplicates.
        await expect(seedCompanyFromDemo(client, targetOrg)).rejects.toThrow(
          /already has 956 row/,
        );
        expect(await tableCounts(client, targetOrg)).toEqual(expectedCounts);
        const second = await seedCompanyFromDemo(client, targetOrg, { replace: true });
        expect(second).toEqual(expectedResult);
        expect(await tableCounts(client, targetOrg)).toEqual(expectedCounts);
        for (const { table, sql } of comparableTables) {
          expect(await symmetricDiff(client, sql, DEMO_ORG_ID, targetOrg), table).toEqual({
            only_demo: 0,
            only_target: 0,
          });
        }

        await cleanupTarget(client, targetOrg);
        cleaned = true;
        expect(await tableCounts(client, targetOrg)).toEqual({
          flat_sales: 0,
          customers: 0,
          categories: 0,
          products: 0,
          orders: 0,
          order_items: 0,
        });
        expect(await tableCounts(client, DEMO_ORG_ID)).toEqual(expectedCounts);
      } finally {
        if (!cleaned) await cleanupTarget(client, targetOrg).catch(() => undefined);
      }
    });
  }, 120_000);

  it("validates the target org ID and refuses the demo company", async () => {
    expect(() => validateTargetOrgId("")).toThrow(/required/);
    expect(() => validateTargetOrgId("   ")).toThrow(/required/);
    expect(() => validateTargetOrgId(DEMO_ORG_ID)).toThrow(/demo company/);
    expect(() => validateTargetOrgId("x".repeat(129))).toThrow(/too long/);
    expect(validateTargetOrgId("  org_abc  ")).toBe("org_abc");
    expect(validateTargetOrgId("Org-1.example_2")).toBe("Org-1.example_2");

    for (const invalid of ["org bad", "org/bad", "../org", "-org", "org<script>"]) {
      expect(() => validateTargetOrgId(invalid), invalid).toThrow(/must start with a letter or digit/);
    }

    await withDirectClient(async (client) => {
      await expect(seedCompanyFromDemo(client, DEMO_ORG_ID)).rejects.toThrow(/demo company/);
      await expect(seedCompanyFromDemo(client, "org bad")).rejects.toThrow(
        /must start with a letter or digit/,
      );
      expect(await tableCounts(client, DEMO_ORG_ID)).toEqual(expectedCounts);
    });
  });
});
