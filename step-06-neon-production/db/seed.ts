import type { Client } from "pg";

/** Demo company loaded by the migrations. */
export const DEMO_ORG_ID = "org_demo_stockroom";

const MAX_ORG_ID_LENGTH = 128;
const ORG_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface SeedOptions {
  /** Required when the target company already has rows in any sales table. */
  replace?: boolean;
}

export interface SeedResult {
  targetOrgId: string;
  flatSalesRowsCopied: number;
  customersCopied: number;
  categoriesCopied: number;
  productsCopied: number;
  ordersCopied: number;
  orderItemsCopied: number;
}

/** Validates a target org ID before any database work. */
export function validateTargetOrgId(orgId: string): string {
  const trimmed = orgId.trim();
  if (trimmed.length === 0) throw new Error("A target org ID is required.");
  if (trimmed.length > MAX_ORG_ID_LENGTH) throw new Error("The target org ID is too long.");
  if (!ORG_ID_PATTERN.test(trimmed)) {
    throw new Error(
      "The target org ID must start with a letter or digit and contain only letters, digits, dots, underscores or hyphens.",
    );
  }
  if (trimmed === DEMO_ORG_ID) {
    throw new Error(
      `Org ${DEMO_ORG_ID} is the demo company. Choose the company that should receive the sample data.`,
    );
  }
  return trimmed;
}

interface TableCounts {
  flat_sales: number;
  customers: number;
  categories: number;
  products: number;
  orders: number;
  order_items: number;
}

const DEMO_COUNTS_SQL = `SELECT (SELECT count(*)::int FROM staging.flat_sales WHERE org_id = $1) AS flat_sales,
       (SELECT count(*)::int FROM public.customers WHERE org_id = $1) AS customers,
       (SELECT count(*)::int FROM public.categories WHERE org_id = $1) AS categories,
       (SELECT count(*)::int FROM public.products WHERE org_id = $1) AS products,
       (SELECT count(*)::int FROM public.orders WHERE org_id = $1) AS orders,
       (SELECT count(*)::int FROM public.order_items WHERE org_id = $1) AS order_items`;

const COPY_CHECK_SQL = `SELECT (SELECT count(*)::int FROM staging.flat_sales WHERE org_id = $1) AS flat_sales,
       (SELECT count(*)::int FROM public.customers WHERE org_id = $1) AS customers,
       (SELECT count(*)::int FROM public.categories WHERE org_id = $1) AS categories,
       (SELECT count(*)::int FROM public.products WHERE org_id = $1) AS products,
       (SELECT count(*)::int FROM public.orders WHERE org_id = $1) AS orders,
       (SELECT count(*)::int FROM public.order_items WHERE org_id = $1) AS order_items,
       (SELECT coalesce(sum(quantity), 0)::int FROM staging.flat_sales WHERE org_id = $1) AS flat_units,
       (SELECT coalesce(round(sum(unit_price * quantity), 2), 0)::text FROM staging.flat_sales WHERE org_id = $1) AS flat_revenue,
       (SELECT coalesce(sum(quantity), 0)::int FROM public.order_items WHERE org_id = $1) AS item_units,
       (SELECT coalesce(round(sum(unit_price * quantity), 2), 0)::text FROM public.order_items WHERE org_id = $1) AS item_revenue`;

interface CopyFacts extends TableCounts {
  flat_units: number;
  flat_revenue: string;
  item_units: number;
  item_revenue: string;
}

interface DemoDataSnapshot {
  categories: string;
  customers: string;
  products: string;
  orders: string;
  order_items: string;
  flat_sales: string;
}

/**
 * Loads the demo rows as JSON while the transaction's tenant context is the
 * demo company. The copy then switches context to the target company, so the
 * seed works even on a table owner that does not bypass row-level security.
 */
const LOAD_DEMO_DATA_SQL = `
SELECT
  (SELECT coalesce(jsonb_agg(jsonb_build_object(
      'category_name', category_name
    ) ORDER BY category_name), '[]'::jsonb)::text
     FROM public.categories
    WHERE org_id = $1) AS categories,
  (SELECT coalesce(jsonb_agg(jsonb_build_object(
      'customer_name', customer_name,
      'customer_email', customer_email,
      'customer_city', customer_city
    ) ORDER BY customer_email), '[]'::jsonb)::text
     FROM public.customers
    WHERE org_id = $1) AS customers,
  (SELECT coalesce(jsonb_agg(jsonb_build_object(
      'product_name', p.product_name,
      'category_name', c.category_name,
      'unit_price', p.unit_price::text
    ) ORDER BY p.product_name), '[]'::jsonb)::text
     FROM public.products p
     JOIN public.categories c
       ON c.org_id = p.org_id AND c.category_id = p.category_id
    WHERE p.org_id = $1) AS products,
  (SELECT coalesce(jsonb_agg(jsonb_build_object(
      'order_id', o.order_id,
      'order_date', o.order_date::text,
      'customer_email', c.customer_email
    ) ORDER BY o.order_id), '[]'::jsonb)::text
     FROM public.orders o
     JOIN public.customers c
       ON c.org_id = o.org_id AND c.customer_id = o.customer_id
    WHERE o.org_id = $1) AS orders,
  (SELECT coalesce(jsonb_agg(jsonb_build_object(
      'order_id', oi.order_id,
      'product_name', p.product_name,
      'quantity', oi.quantity,
      'unit_price', oi.unit_price::text
    ) ORDER BY oi.order_id, p.product_name), '[]'::jsonb)::text
     FROM public.order_items oi
     JOIN public.products p
       ON p.org_id = oi.org_id AND p.product_id = oi.product_id
    WHERE oi.org_id = $1) AS order_items,
  (SELECT coalesce(jsonb_agg(jsonb_build_object(
      'seq', flat.seq,
      'order_id', flat.order_id,
      'order_date', flat.order_date::text,
      'customer_name', flat.customer_name,
      'customer_email', flat.customer_email,
      'customer_city', flat.customer_city,
      'product_name', flat.product_name,
      'product_category', flat.product_category,
      'unit_price', flat.unit_price::text,
      'quantity', flat.quantity
    ) ORDER BY flat.seq), '[]'::jsonb)::text
     FROM (
       SELECT row_number() OVER (ORDER BY row_id)::int AS seq,
              order_id, order_date, customer_name, customer_email, customer_city,
              product_name, product_category, unit_price, quantity
         FROM staging.flat_sales
        WHERE org_id = $1
     ) flat) AS flat_sales`;

function assertCopiedFacts(
  label: string,
  target: CopyFacts | undefined,
  demo: CopyFacts | undefined,
): void {
  if (!target || !demo) throw new Error(`${label} verification returned no row.`);
  for (const key of Object.keys(demo) as Array<keyof CopyFacts>) {
    if (target[key] !== demo[key]) {
      throw new Error(
        `Seed verification failed before commit (${key}): demo has ${String(demo[key])}, target has ${String(target[key])}.`,
      );
    }
  }
}

async function setTransactionTenant(client: Client, orgId: string): Promise<void> {
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
}

/**
 * Copies the demo company's sample data into another company: the flat
 * spreadsheet (for later comparisons) and all five normalized tables.
 * Runs in one transaction under a transaction advisory lock keyed by the
 * target org: refuses to overwrite existing target rows unless replace is
 * true, maps natural keys to new identity IDs, checks copied counts and
 * totals against the demo before committing, and leaves the demo untouched.
 *
 * The transaction sets tenant context to the demo company while loading its
 * rows and to the target company for writes and verification, so the script
 * does not rely on the table owner bypassing row-level security.
 */
export async function seedCompanyFromDemo(
  client: Client,
  targetOrgId: string,
  options: SeedOptions = {},
): Promise<SeedResult> {
  const target = validateTargetOrgId(targetOrgId);
  const replace = options.replace === true;

  await client.query("BEGIN");
  try {
    // Serializes concurrent seeds for the same company until commit/rollback.
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext('learn-mcp-step-06-seed'), hashtext($1))",
      [target],
    );

    const tables = await client.query<{
      flat_sales: string | null;
      customers: string | null;
      categories: string | null;
      products: string | null;
      orders: string | null;
      order_items: string | null;
    }>(
      `SELECT to_regclass('staging.flat_sales')::text AS flat_sales,
              to_regclass('public.customers')::text AS customers,
              to_regclass('public.categories')::text AS categories,
              to_regclass('public.products')::text AS products,
              to_regclass('public.orders')::text AS orders,
              to_regclass('public.order_items')::text AS order_items`,
    );
    if (Object.values(tables.rows[0] ?? {}).some((table) => table === null)) {
      throw new Error(
        "The sales tables are missing. Run `npm run db:migrate` before seeding.",
      );
    }

    await setTransactionTenant(client, DEMO_ORG_ID);
    const demo = await client.query<CopyFacts>(COPY_CHECK_SQL, [DEMO_ORG_ID]);
    const demoFacts = demo.rows[0];
    if (!demoFacts || Object.values(demoFacts).some((value) => value === 0 || value === "0.00")) {
      throw new Error(
        "The demo company has no sample data to copy. Run `npm run db:migrate` first.",
      );
    }
    const source = await client.query<DemoDataSnapshot>(LOAD_DEMO_DATA_SQL, [DEMO_ORG_ID]);
    const demoRows = source.rows[0];
    if (!demoRows) throw new Error("Loading the demo company's rows returned no result.");

    await setTransactionTenant(client, target);
    const existing = await client.query<TableCounts>(DEMO_COUNTS_SQL, [target]);
    const existingCounts = existing.rows[0];
    const existingRows = existingCounts
      ? Object.values(existingCounts).reduce((sum, count) => sum + count, 0)
      : 0;
    if (existingRows > 0 && !replace) {
      throw new Error(
        `Org "${target}" already has ${existingRows} row(s) in the sales tables. Re-run with --replace (or pass { replace: true }) to delete and replace its data.`,
      );
    }

    // Replace a previous copy (only when --replace was given for non-empty
    // targets), children before parents so the foreign keys stay satisfied.
    await client.query("DELETE FROM public.order_items WHERE org_id = $1", [target]);
    await client.query("DELETE FROM public.orders WHERE org_id = $1", [target]);
    await client.query("DELETE FROM public.products WHERE org_id = $1", [target]);
    await client.query("DELETE FROM public.customers WHERE org_id = $1", [target]);
    await client.query("DELETE FROM public.categories WHERE org_id = $1", [target]);
    await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [target]);

    // Categories and customers get new identity IDs in the target org.
    const categories = await client.query(
      `INSERT INTO public.categories (org_id, category_name)
       SELECT $1::text, source.category_name
       FROM jsonb_to_recordset($2::jsonb) AS source(category_name text)
       ORDER BY source.category_name`,
      [target, demoRows.categories],
    );

    const customers = await client.query(
      `INSERT INTO public.customers (org_id, customer_name, customer_email, customer_city)
       SELECT $1::text, source.customer_name, source.customer_email, source.customer_city
       FROM jsonb_to_recordset($2::jsonb) AS source(
         customer_name text, customer_email text, customer_city text
       )
       ORDER BY source.customer_email`,
      [target, demoRows.customers],
    );

    // Products, orders and order items map natural keys to the new target IDs.
    const products = await client.query(
      `INSERT INTO public.products (org_id, product_name, category_id, unit_price)
       SELECT $1::text, source.product_name, target_category.category_id,
              source.unit_price::numeric
       FROM jsonb_to_recordset($2::jsonb) AS source(
         product_name text, category_name text, unit_price text
       )
       JOIN public.categories target_category
         ON target_category.org_id = $1
        AND target_category.category_name = source.category_name
       ORDER BY source.product_name`,
      [target, demoRows.products],
    );

    const orders = await client.query(
      `INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
       SELECT $1::text, source.order_id, source.order_date::date, target_customer.customer_id
       FROM jsonb_to_recordset($2::jsonb) AS source(
         order_id text, order_date text, customer_email text
       )
       JOIN public.customers target_customer
         ON target_customer.org_id = $1
        AND target_customer.customer_email = source.customer_email
       ORDER BY source.order_id`,
      [target, demoRows.orders],
    );

    const orderItems = await client.query(
      `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1::text, source.order_id, target_product.product_id,
              source.quantity, source.unit_price::numeric
       FROM jsonb_to_recordset($2::jsonb) AS source(
         order_id text, product_name text, quantity integer, unit_price text
       )
       JOIN public.products target_product
         ON target_product.org_id = $1
        AND target_product.product_name = source.product_name
       ORDER BY source.order_id, source.product_name`,
      [target, demoRows.order_items],
    );

    const flatSales = await client.query(
      `INSERT INTO staging.flat_sales
         (org_id, order_id, order_date, customer_name, customer_email, customer_city,
          product_name, product_category, unit_price, quantity)
       SELECT $1::text, source.order_id, source.order_date::date, source.customer_name,
              source.customer_email, source.customer_city, source.product_name,
              source.product_category, source.unit_price::numeric, source.quantity
       FROM jsonb_to_recordset($2::jsonb) AS source(
         seq integer, order_id text, order_date text, customer_name text,
         customer_email text, customer_city text, product_name text,
         product_category text, unit_price text, quantity integer
       )
       ORDER BY source.seq`,
      [target, demoRows.flat_sales],
    );

    const copied: TableCounts = {
      flat_sales: flatSales.rowCount ?? 0,
      customers: customers.rowCount ?? 0,
      categories: categories.rowCount ?? 0,
      products: products.rowCount ?? 0,
      orders: orders.rowCount ?? 0,
      order_items: orderItems.rowCount ?? 0,
    };
    for (const key of Object.keys(copied) as Array<keyof TableCounts>) {
      if (copied[key] !== demoFacts[key]) {
        throw new Error(
          `Seed verification failed before commit (${key}): expected ${demoFacts[key]} copied row(s), got ${copied[key]}.`,
        );
      }
    }

    const targetCheck = await client.query<CopyFacts>(COPY_CHECK_SQL, [target]);
    assertCopiedFacts("Seeded company copy", targetCheck.rows[0], demoFacts);

    await setTransactionTenant(client, DEMO_ORG_ID);
    const demoCheck = await client.query<CopyFacts>(COPY_CHECK_SQL, [DEMO_ORG_ID]);
    assertCopiedFacts("Demo data changed during seed", demoCheck.rows[0], demoFacts);

    await client.query("COMMIT");
    return {
      targetOrgId: target,
      flatSalesRowsCopied: copied.flat_sales,
      customersCopied: copied.customers,
      categoriesCopied: copied.categories,
      productsCopied: copied.products,
      ordersCopied: copied.orders,
      orderItemsCopied: copied.order_items,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}
