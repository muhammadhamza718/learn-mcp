import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, inject, it } from "vitest";
import { DEMO_ORG_ID } from "../db/seed";
import { queryDatabase } from "../src/db";
import { queryAsTenant } from "./helpers/sales-fixtures";

const directDatabaseUrl = inject("testDirectDatabaseUrl");

async function withRolledBackClient(run: (client: Client) => Promise<void>): Promise<void> {
  const client = new Client({ connectionString: directDatabaseUrl });
  client.on("error", () => undefined);
  await client.connect();
  try {
    await client.query("BEGIN");
    await run(client);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    await client.end().catch(() => undefined);
  }
}

async function expectSqlFailure(
  client: Client,
  sql: string,
  params: unknown[],
  expected: { code: string; constraint?: string; message?: RegExp },
): Promise<void> {
  let caught: unknown;
  try {
    await client.query(sql, params);
  } catch (error) {
    caught = error;
  }
  try {
    expect(caught, `expected the database to reject: ${sql}`).toBeDefined();
    const pgError = caught as { code?: string; constraint?: string; message?: string };
    expect(pgError.code).toBe(expected.code);
    if (expected.constraint) {
      expect(pgError.constraint).toBe(expected.constraint);
    }
    if (expected.message) {
      expect(pgError.message ?? "").toMatch(expected.message);
    }
  } finally {
    // The caller creates one "probe" savepoint before the first probe; a
    // rollback keeps that savepoint defined for the next rejected query.
    await client.query("ROLLBACK TO SAVEPOINT probe");
  }
}

describe("normalized 3NF sales schema (demo company)", () => {
  it("holds the expected counts, totals and date range", async () => {
    const result = await queryAsTenant<{
      customers: number;
      categories: number;
      products: number;
      orders: number;
      order_items: number;
      units: number;
      revenue: string;
      first_order: string;
      last_order: string;
      other_org_rows: number;
    }>(
      env.HYPERDRIVE.connectionString,
      DEMO_ORG_ID,
      `SELECT (SELECT count(*)::int FROM public.customers WHERE org_id = $1) AS customers,
              (SELECT count(*)::int FROM public.categories WHERE org_id = $1) AS categories,
              (SELECT count(*)::int FROM public.products WHERE org_id = $1) AS products,
              (SELECT count(*)::int FROM public.orders WHERE org_id = $1) AS orders,
              (SELECT count(*)::int FROM public.order_items WHERE org_id = $1) AS order_items,
              (SELECT sum(quantity)::int FROM public.order_items WHERE org_id = $1) AS units,
              (SELECT round(sum(unit_price * quantity), 2)::text FROM public.order_items WHERE org_id = $1) AS revenue,
              (SELECT min(order_date)::text FROM public.orders WHERE org_id = $1) AS first_order,
              (SELECT max(order_date)::text FROM public.orders WHERE org_id = $1) AS last_order,
              ((SELECT count(*) FROM public.customers WHERE org_id <> $1)
               + (SELECT count(*) FROM public.categories WHERE org_id <> $1)
               + (SELECT count(*) FROM public.products WHERE org_id <> $1)
               + (SELECT count(*) FROM public.orders WHERE org_id <> $1)
               + (SELECT count(*) FROM public.order_items WHERE org_id <> $1))::int AS other_org_rows`,
      [DEMO_ORG_ID],
    );

    expect(result.rows[0]).toEqual({
      customers: 40,
      categories: 8,
      products: 25,
      orders: 180,
      order_items: 353,
      units: 1576,
      revenue: "61426.35",
      first_order: "2026-01-05",
      last_order: "2026-12-20",
      other_org_rows: 0,
    });
  });

  it("splits the combined cell into one product per line and keeps the money totals", async () => {
    const totals = await queryAsTenant<{
      flat_rows: number;
      line_rows: number;
      flat_units: number;
      line_units: number;
      flat_revenue: string;
      line_revenue: string;
    }>(
      env.HYPERDRIVE.connectionString,
      DEMO_ORG_ID,
      `SELECT (SELECT count(*)::int FROM staging.flat_sales WHERE org_id = $1) AS flat_rows,
              (SELECT count(*)::int FROM public.order_items WHERE org_id = $1) AS line_rows,
              (SELECT sum(quantity)::int FROM staging.flat_sales WHERE org_id = $1) AS flat_units,
              (SELECT sum(quantity)::int FROM public.order_items WHERE org_id = $1) AS line_units,
              (SELECT round(sum(unit_price * quantity), 2)::text FROM staging.flat_sales WHERE org_id = $1) AS flat_revenue,
              (SELECT round(sum(unit_price * quantity), 2)::text FROM public.order_items WHERE org_id = $1) AS line_revenue`,
      [DEMO_ORG_ID],
    );
    expect(totals.rows[0]).toEqual({
      flat_rows: 350,
      line_rows: 353,
      flat_units: 1576,
      line_units: 1576,
      flat_revenue: "61426.35",
      line_revenue: "61426.35",
    });

    const commaNames = await queryAsTenant<{ count: number }>(
      env.HYPERDRIVE.connectionString,
      DEMO_ORG_ID,
      "SELECT count(*)::int AS count FROM public.products WHERE org_id = $1 AND product_name LIKE '%,%'",
      [DEMO_ORG_ID],
    );
    expect(commaNames.rows[0]?.count).toBe(0);

    const productTotals = await queryAsTenant<{
      product_name: string;
      lines: number;
      units: number;
      revenue: string;
    }>(
      env.HYPERDRIVE.connectionString,
      DEMO_ORG_ID,
      `SELECT p.product_name,
              count(*)::int AS lines,
              sum(oi.quantity)::int AS units,
              round(sum(oi.unit_price * oi.quantity), 2)::text AS revenue
       FROM public.order_items oi
       JOIN public.products p
         ON p.org_id = oi.org_id AND p.product_id = oi.product_id
       WHERE oi.org_id = $1 AND p.product_name IN ('Desk Organizer', 'Pen Cup')
       GROUP BY p.product_name
       ORDER BY p.product_name`,
      [DEMO_ORG_ID],
    );
    expect(productTotals.rows).toEqual([
      { product_name: "Desk Organizer", lines: 28, units: 124, revenue: "2232.00" },
      { product_name: "Pen Cup", lines: 18, units: 63, revenue: "1134.00" },
    ]);

    const affectedOrders = await queryAsTenant<{
      order_id: string;
      product_name: string;
      quantity: number;
      unit_price: string;
    }>(
      env.HYPERDRIVE.connectionString,
      DEMO_ORG_ID,
      `SELECT oi.order_id, p.product_name, oi.quantity, oi.unit_price::text
       FROM public.order_items oi
       JOIN public.products p
         ON p.org_id = oi.org_id AND p.product_id = oi.product_id
       WHERE oi.org_id = $1
         AND oi.order_id IN ('SO-2026-0031', 'SO-2026-0082', 'SO-2026-0143')
         AND p.product_name IN ('Desk Organizer', 'Pen Cup')
       ORDER BY oi.order_id, p.product_name`,
      [DEMO_ORG_ID],
    );
    const expectedLines = ["SO-2026-0031", "SO-2026-0082", "SO-2026-0143"].flatMap((orderId) => [
      { order_id: orderId, product_name: "Desk Organizer", quantity: 1, unit_price: "18.00" },
      { order_id: orderId, product_name: "Pen Cup", quantity: 1, unit_price: "18.00" },
    ]);
    expect(affectedOrders.rows).toEqual(expectedLines);
  });

  it("applies the latest-order city rule and moves customer and category columns to their own tables", async () => {
    const maya = await queryAsTenant<{
      customer_name: string;
      customer_email: string;
      customer_city: string;
    }>(
      env.HYPERDRIVE.connectionString,
      DEMO_ORG_ID,
      `SELECT customer_name, customer_email, customer_city
       FROM public.customers
       WHERE org_id = $1 AND customer_email = $2`,
      [DEMO_ORG_ID, "maya.patel@example.com"],
    );
    expect(maya.rows).toEqual([
      {
        customer_name: "Maya Patel",
        customer_email: "maya.patel@example.com",
        customer_city: "Denver",
      },
    ]);

    const movedColumns = await queryDatabase<{ count: number }>(
      env.HYPERDRIVE.connectionString,
      `SELECT count(*)::int AS count
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND ((table_name = 'orders' AND column_name IN ('customer_name', 'customer_email', 'customer_city'))
           OR (table_name = 'products' AND column_name = 'product_category'))`,
    );
    expect(movedColumns.rows[0]?.count).toBe(0);
  });

  it("keeps the final schema in public and drops the intermediate 1NF table", async () => {
    const result = await queryDatabase<{
      one_nf_dropped: boolean;
      flat_present: boolean;
      customers_present: boolean;
      categories_present: boolean;
      products_present: boolean;
      orders_present: boolean;
      order_items_present: boolean;
    }>(
      env.HYPERDRIVE.connectionString,
      `SELECT to_regclass('staging.sales_1nf') IS NULL AS one_nf_dropped,
              to_regclass('staging.flat_sales') IS NOT NULL AS flat_present,
              to_regclass('public.customers') IS NOT NULL AS customers_present,
              to_regclass('public.categories') IS NOT NULL AS categories_present,
              to_regclass('public.products') IS NOT NULL AS products_present,
              to_regclass('public.orders') IS NOT NULL AS orders_present,
              to_regclass('public.order_items') IS NOT NULL AS order_items_present`,
    );
    expect(result.rows[0]).toEqual({
      one_nf_dropped: true,
      flat_present: true,
      customers_present: true,
      categories_present: true,
      products_present: true,
      orders_present: true,
      order_items_present: true,
    });
  });

  it("uses generated identity IDs, composite keys with org_id, and all required constraints", async () => {
    const columns = await queryDatabase<{
      columns: number;
      nullable: number;
    }>(
      env.HYPERDRIVE.connectionString,
      `SELECT count(*)::int AS columns,
              (count(*) FILTER (WHERE is_nullable <> 'NO'))::int AS nullable
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name IN ('customers', 'categories', 'products', 'orders', 'order_items')`,
    );
    expect(columns.rows[0]).toEqual({ columns: 22, nullable: 0 });

    const identities = await queryDatabase<{
      table_name: string;
      column_name: string;
      identity_generation: string;
    }>(
      env.HYPERDRIVE.connectionString,
      `SELECT table_name, column_name, identity_generation
       FROM information_schema.columns
       WHERE table_schema = 'public' AND is_identity = 'YES'
       ORDER BY table_name, column_name`,
    );
    expect(
      identities.rows.map((row) => ({
        table: row.table_name,
        column: row.column_name,
        generation: row.identity_generation,
      })),
    ).toEqual([
      { table: "categories", column: "category_id", generation: "ALWAYS" },
      { table: "customers", column: "customer_id", generation: "ALWAYS" },
      { table: "products", column: "product_id", generation: "ALWAYS" },
    ]);

    const keys = await queryDatabase<{
      table_name: string;
      conname: string;
      contype: string;
      def: string;
    }>(
      env.HYPERDRIVE.connectionString,
      `SELECT c.relname AS table_name,
              con.conname,
              con.contype::text AS contype,
              pg_get_constraintdef(con.oid) AS def
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relname IN ('customers', 'categories', 'products', 'orders', 'order_items')
         AND con.contype IN ('p', 'f', 'u', 'c')
       ORDER BY c.relname, con.conname`,
    );
    const keyRows = keys.rows.filter((row) => row.contype !== "c");
    expect(keyRows).toHaveLength(12);
    for (const row of keyRows) {
      expect(row.def, `${row.conname} must include org_id`).toContain("org_id");
    }
    expect(
      Object.fromEntries(
        keyRows.filter((row) => row.contype === "p").map((row) => [row.table_name, row.def]),
      ),
    ).toEqual({
      categories: "PRIMARY KEY (org_id, category_id)",
      customers: "PRIMARY KEY (org_id, customer_id)",
      order_items: "PRIMARY KEY (org_id, order_id, product_id)",
      orders: "PRIMARY KEY (org_id, order_id)",
      products: "PRIMARY KEY (org_id, product_id)",
    });
    expect(
      keyRows.filter((row) => row.contype === "f").map((row) => row.conname).sort(),
    ).toEqual([
      "order_items_order_fkey",
      "order_items_product_fkey",
      "orders_customer_fkey",
      "products_category_fkey",
    ]);
    expect(
      keyRows.filter((row) => row.contype === "u").map((row) => row.conname).sort(),
    ).toEqual([
      "categories_org_id_category_name_key",
      "customers_org_id_customer_email_key",
      "products_org_id_product_name_key",
    ]);
    expect(keys.rows.filter((row) => row.contype === "c")).toHaveLength(15);
  });

  it("allows the same natural keys and order IDs in another company", async () => {
    const otherOrg = `org_test_schema_${crypto.randomUUID()}`;

    await withRolledBackClient(async (client) => {
      const category = await client.query<{ id: string }>(
        `INSERT INTO public.categories (org_id, category_name)
         VALUES ($1, 'Office Supplies')
         RETURNING category_id::text AS id`,
        [otherOrg],
      );
      const customer = await client.query<{ id: string }>(
        `INSERT INTO public.customers (org_id, customer_name, customer_email, customer_city)
         VALUES ($1, 'Maya Patel', 'maya.patel@example.com', 'Denver')
         RETURNING customer_id::text AS id`,
        [otherOrg],
      );
      const product = await client.query<{ id: string }>(
        `INSERT INTO public.products (org_id, product_name, category_id, unit_price)
         VALUES ($1, 'Desk Organizer', $2, 18.00)
         RETURNING product_id::text AS id`,
        [otherOrg, category.rows[0]?.id],
      );
      await client.query(
        `INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
         VALUES ($1, 'SO-2026-0001', DATE '2026-01-05', $2)`,
        [otherOrg, customer.rows[0]?.id],
      );
      await client.query(
        `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
         VALUES ($1, 'SO-2026-0001', $2, 1, 18.00)`,
        [otherOrg, product.rows[0]?.id],
      );

      const counts = await client.query<{
        customers: number;
        categories: number;
        products: number;
        orders: number;
        order_items: number;
      }>(
        `SELECT (SELECT count(*)::int FROM public.customers WHERE org_id = $1) AS customers,
                (SELECT count(*)::int FROM public.categories WHERE org_id = $1) AS categories,
                (SELECT count(*)::int FROM public.products WHERE org_id = $1) AS products,
                (SELECT count(*)::int FROM public.orders WHERE org_id = $1) AS orders,
                (SELECT count(*)::int FROM public.order_items WHERE org_id = $1) AS order_items`,
        [otherOrg],
      );
      expect(counts.rows[0]).toEqual({
        customers: 1,
        categories: 1,
        products: 1,
        orders: 1,
        order_items: 1,
      });
    });
  });

  it("rejects invalid data and cross-company references, then leaves no probe rows", async () => {
    const otherOrg = `org_test_schema_${crypto.randomUUID()}`;

    await withRolledBackClient(async (client) => {
      const demoIds = await client.query<{
        customer_id: string;
        category_id: string;
        product_id: string;
      }>(
        `SELECT c.customer_id::text AS customer_id,
                cat.category_id::text AS category_id,
                p.product_id::text AS product_id
         FROM public.customers c
         CROSS JOIN public.categories cat
         CROSS JOIN public.products p
         WHERE c.org_id = $1 AND c.customer_email = 'maya.patel@example.com'
           AND cat.org_id = $1 AND cat.category_name = 'Office Supplies'
           AND p.org_id = $1 AND p.product_name = 'Desk Organizer'`,
        [DEMO_ORG_ID],
      );
      const demo = demoIds.rows[0];
      if (!demo) throw new Error("The demo company is missing its normalized seed rows.");

      const demoOrder = await client.query<{ order_id: string }>(
        `SELECT order_id FROM public.orders
         WHERE org_id = $1 AND order_id <> 'SO-2026-0001'
         ORDER BY order_id LIMIT 1`,
        [DEMO_ORG_ID],
      );
      const demoOrderId = demoOrder.rows[0]?.order_id ?? "SO-2026-0002";

      const category = await client.query<{ id: string }>(
        `INSERT INTO public.categories (org_id, category_name)
         VALUES ($1, 'Office Supplies')
         RETURNING category_id::text AS id`,
        [otherOrg],
      );
      const customer = await client.query<{ id: string }>(
        `INSERT INTO public.customers (org_id, customer_name, customer_email, customer_city)
         VALUES ($1, 'Maya Patel', 'maya.patel@example.com', 'Denver')
         RETURNING customer_id::text AS id`,
        [otherOrg],
      );
      const product = await client.query<{ id: string }>(
        `INSERT INTO public.products (org_id, product_name, category_id, unit_price)
         VALUES ($1, 'Desk Organizer', $2, 18.00)
         RETURNING product_id::text AS id`,
        [otherOrg, category.rows[0]?.id],
      );
      const categoryId = category.rows[0]?.id;
      const customerId = customer.rows[0]?.id;
      const productId = product.rows[0]?.id;
      expect(categoryId && customerId && productId).toBeTruthy();

      await client.query(
        `INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
         VALUES ($1, 'SO-2026-0001', DATE '2026-01-05', $2)`,
        [otherOrg, customerId],
      );
      await client.query(
        `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
         VALUES ($1, 'SO-2026-0001', $2, 1, 18.00)`,
        [otherOrg, productId],
      );
      await client.query(
        `INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
         VALUES ($1, 'SO-PROBE-0001', DATE '2026-01-06', $2)`,
        [otherOrg, customerId],
      );
      await client.query("SAVEPOINT probe");

      const orderItemSql = `INSERT INTO public.order_items
        (org_id, order_id, product_id, quantity, unit_price)
        VALUES ($1, $2, $3, $4, $5)`;

      await expectSqlFailure(
        client,
        orderItemSql,
        [otherOrg, "SO-PROBE-0001", productId, 0, 18],
        { code: "23514", constraint: "order_items_quantity_check" },
      );
      await expectSqlFailure(
        client,
        orderItemSql,
        [otherOrg, "SO-PROBE-0001", productId, null, 18],
        { code: "23502", message: /null value in column "quantity"/ },
      );
      await expectSqlFailure(
        client,
        orderItemSql,
        [otherOrg, "SO-PROBE-0001", productId, 1, -1],
        { code: "23514", constraint: "order_items_unit_price_check" },
      );
      await expectSqlFailure(
        client,
        orderItemSql,
        [otherOrg, "SO-2026-0001", productId, 1, 18],
        { code: "23505", constraint: "order_items_pkey" },
      );
      await expectSqlFailure(
        client,
        `INSERT INTO public.products (org_id, product_name, category_id, unit_price)
         VALUES ($1, 'Probe Product', $2, -1)`,
        [otherOrg, categoryId],
        { code: "23514", constraint: "products_unit_price_check" },
      );
      await expectSqlFailure(
        client,
        `INSERT INTO public.products (org_id, product_name, category_id, unit_price)
         VALUES ($1, '', $2, 1.00)`,
        [otherOrg, categoryId],
        { code: "23514", constraint: "products_product_name_check" },
      );
      await expectSqlFailure(
        client,
        `INSERT INTO public.products (org_id, product_name, category_id, unit_price)
         VALUES ($1, 'Desk Organizer', $2, 18.00)`,
        [otherOrg, categoryId],
        { code: "23505", constraint: "products_org_id_product_name_key" },
      );
      await expectSqlFailure(
        client,
        `INSERT INTO public.categories (org_id, category_name) VALUES ($1, 'Office Supplies')`,
        [otherOrg],
        { code: "23505", constraint: "categories_org_id_category_name_key" },
      );
      await expectSqlFailure(
        client,
        `INSERT INTO public.categories (org_id, category_name) VALUES ('', 'Empty Org')`,
        [],
        { code: "23514", constraint: "categories_org_id_check" },
      );
      await expectSqlFailure(
        client,
        `INSERT INTO public.customers (org_id, customer_name, customer_email, customer_city)
         VALUES ($1, 'Other Maya', 'maya.patel@example.com', 'Denver')`,
        [otherOrg],
        { code: "23505", constraint: "customers_org_id_customer_email_key" },
      );
      await expectSqlFailure(
        client,
        `INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
         VALUES ($1, 'SO-PROBE-0002', NULL, $2)`,
        [otherOrg, customerId],
        { code: "23502", message: /null value in column "order_date"/ },
      );
      await expectSqlFailure(
        client,
        `INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
         VALUES ($1, 'SO-2026-0001', DATE '2026-02-01', $2)`,
        [otherOrg, customerId],
        { code: "23505", constraint: "orders_pkey" },
      );

      // Cross-company references: each key includes org_id, so a row in one
      // company cannot point at a row that belongs to another company.
      await expectSqlFailure(
        client,
        `INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
         VALUES ($1, 'SO-XORG-CUSTOMER', DATE '2026-02-01', $2)`,
        [otherOrg, demo.customer_id],
        { code: "23503", constraint: "orders_customer_fkey" },
      );
      await expectSqlFailure(
        client,
        `INSERT INTO public.products (org_id, product_name, category_id, unit_price)
         VALUES ($1, 'Probe Category Link', $2, 1.00)`,
        [otherOrg, demo.category_id],
        { code: "23503", constraint: "products_category_fkey" },
      );
      await expectSqlFailure(
        client,
        orderItemSql,
        [otherOrg, demoOrderId, productId, 1, 18],
        { code: "23503", constraint: "order_items_order_fkey" },
      );
      await expectSqlFailure(
        client,
        orderItemSql,
        [otherOrg, "SO-2026-0001", demo.product_id, 1, 18],
        { code: "23503", constraint: "order_items_product_fkey" },
      );
    });

    const residue = await queryAsTenant<{
      customers: number;
      categories: number;
      products: number;
      orders: number;
      order_items: number;
    }>(
      env.HYPERDRIVE.connectionString,
      otherOrg,
      `SELECT (SELECT count(*)::int FROM public.customers WHERE org_id = $1) AS customers,
              (SELECT count(*)::int FROM public.categories WHERE org_id = $1) AS categories,
              (SELECT count(*)::int FROM public.products WHERE org_id = $1) AS products,
              (SELECT count(*)::int FROM public.orders WHERE org_id = $1) AS orders,
              (SELECT count(*)::int FROM public.order_items WHERE org_id = $1) AS order_items`,
      [otherOrg],
    );
    expect(residue.rows[0]).toEqual({
      customers: 0,
      categories: 0,
      products: 0,
      orders: 0,
      order_items: 0,
    });
  }, 60_000);

  it("indexes foreign keys and dates, and enforces whitespace and case-insensitive email rules", async () => {
    const indexes = await queryDatabase<{ indexname: string; indexdef: string }>(
      env.HYPERDRIVE.connectionString,
      `SELECT indexname, indexdef
       FROM pg_indexes
       WHERE schemaname = 'public'
         AND tablename IN ('customers', 'categories', 'products', 'orders', 'order_items')
       ORDER BY indexname`,
    );
    expect(indexes.rows.map((row) => row.indexname)).toEqual([
      "categories_org_id_category_name_key",
      "categories_pkey",
      "customers_org_id_customer_email_key",
      "customers_org_id_lower_customer_email_key",
      "customers_pkey",
      "order_items_org_id_product_id_idx",
      "order_items_pkey",
      "orders_org_id_customer_id_idx",
      "orders_org_id_order_date_idx",
      "orders_pkey",
      "products_org_id_category_id_idx",
      "products_org_id_product_name_key",
      "products_pkey",
    ]);
    const definitions = new Map(indexes.rows.map((row) => [row.indexname, row.indexdef]));
    for (const [name, fragments] of [
      ["orders_org_id_customer_id_idx", ["org_id", "customer_id"]],
      ["orders_org_id_order_date_idx", ["org_id", "order_date"]],
      ["products_org_id_category_id_idx", ["org_id", "category_id"]],
      ["order_items_org_id_product_id_idx", ["org_id", "product_id"]],
      ["customers_org_id_lower_customer_email_key", ["org_id", "lower"]],
    ] as Array<[string, string[]]>) {
      const def = definitions.get(name) ?? "";
      for (const fragment of fragments) expect(def, `${name} definition`).toContain(fragment);
    }

    const otherOrg = `org_test_schema_${crypto.randomUUID()}`;
    await withRolledBackClient(async (client) => {
      const category = await client.query<{ id: string }>(
        `INSERT INTO public.categories (org_id, category_name)
         VALUES ($1, 'Office Supplies')
         RETURNING category_id::text AS id`,
        [otherOrg],
      );
      const customer = await client.query<{ id: string }>(
        `INSERT INTO public.customers (org_id, customer_name, customer_email, customer_city)
         VALUES ($1, 'Maya Patel', 'maya.patel@example.com', 'Denver')
         RETURNING customer_id::text AS id`,
        [otherOrg],
      );
      const product = await client.query<{ id: string }>(
        `INSERT INTO public.products (org_id, product_name, category_id, unit_price)
         VALUES ($1, 'Desk Organizer', $2, 18.00)
         RETURNING product_id::text AS id`,
        [otherOrg, category.rows[0]?.id],
      );
      const categoryId = category.rows[0]?.id;
      const customerId = customer.rows[0]?.id;
      const productId = product.rows[0]?.id;
      expect(categoryId && customerId && productId).toBeTruthy();
      await client.query("SAVEPOINT probe");

      const whitespaceChecks: Array<[string, unknown[], string]> = [
        [
          `INSERT INTO public.categories (org_id, category_name) VALUES ($1, '   ')`,
          [otherOrg],
          "categories_category_name_check",
        ],
        [
          `INSERT INTO public.categories (org_id, category_name) VALUES ('   ', 'Office Supplies')`,
          [],
          "categories_org_id_check",
        ],
        [
          `INSERT INTO public.customers (org_id, customer_name, customer_email, customer_city)
           VALUES ($1, E'\\t\\n', 'blank@example.com', 'Denver')`,
          [otherOrg],
          "customers_customer_name_check",
        ],
        [
          `INSERT INTO public.customers (org_id, customer_name, customer_email, customer_city)
           VALUES ($1, 'Blank Email', '   ', 'Denver')`,
          [otherOrg],
          "customers_customer_email_check",
        ],
        [
          `INSERT INTO public.customers (org_id, customer_name, customer_email, customer_city)
           VALUES ($1, 'Blank City', 'blank@example.com', '   ')`,
          [otherOrg],
          "customers_customer_city_check",
        ],
        [
          `INSERT INTO public.products (org_id, product_name, category_id, unit_price)
           VALUES ($1, '   ', $2, 1.00)`,
          [otherOrg, categoryId],
          "products_product_name_check",
        ],
        [
          `INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
           VALUES ($1, '   ', DATE '2026-01-01', $2)`,
          [otherOrg, customerId],
          "orders_order_id_check",
        ],
        [
          `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
           VALUES ($1, '   ', $2, 1, 18.00)`,
          [otherOrg, productId],
          "order_items_order_id_check",
        ],
      ];
      for (const [sql, params, constraint] of whitespaceChecks) {
        await expectSqlFailure(client, sql, params, {
          code: "23514",
          constraint,
        });
      }

      await expectSqlFailure(
        client,
        `INSERT INTO public.customers (org_id, customer_name, customer_email, customer_city)
         VALUES ($1, 'Maya Patel', 'Maya.Patel@Example.com', 'Denver')`,
        [otherOrg],
        { code: "23505", constraint: "customers_org_id_lower_customer_email_key" },
      );
    });
  });

  it("keeps order_items.unit_price as a copy on purpose when the catalog price changes", async () => {
    await withRolledBackClient(async (client) => {
      const readProduct = async () => {
        const result = await client.query<{
          catalog_price: string;
          lines: number;
          sale_prices: string[];
          units: number;
          line_revenue: string;
        }>(
          `SELECT p.unit_price::text AS catalog_price,
                  count(*)::int AS lines,
                  array_agg(DISTINCT oi.unit_price::text ORDER BY oi.unit_price::text) AS sale_prices,
                  sum(oi.quantity)::int AS units,
                  round(sum(oi.unit_price * oi.quantity), 2)::text AS line_revenue
           FROM public.products p
           JOIN public.order_items oi
             ON oi.org_id = p.org_id AND oi.product_id = p.product_id
           WHERE p.org_id = $1 AND p.product_name = 'Desk Organizer'
           GROUP BY p.unit_price`,
          [DEMO_ORG_ID],
        );
        return result.rows[0];
      };

      expect(await readProduct()).toEqual({
        catalog_price: "18.00",
        lines: 28,
        sale_prices: ["18.00"],
        units: 124,
        line_revenue: "2232.00",
      });

      await client.query(
        `UPDATE public.products SET unit_price = 99.00
         WHERE org_id = $1 AND product_name = 'Desk Organizer'`,
        [DEMO_ORG_ID],
      );

      expect(await readProduct()).toEqual({
        catalog_price: "99.00",
        lines: 28,
        sale_prices: ["18.00"],
        units: 124,
        line_revenue: "2232.00",
      });

      const total = await client.query<{ revenue: string }>(
        `SELECT round(sum(unit_price * quantity), 2)::text AS revenue
         FROM public.order_items WHERE org_id = $1`,
        [DEMO_ORG_ID],
      );
      expect(total.rows[0]?.revenue).toBe("61426.35");
    });
  });
});
