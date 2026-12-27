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

/**
 * Copies the demo company's sample data into another company: the flat
 * spreadsheet (for later comparisons) and all five normalized tables.
 * Runs in one transaction under a transaction advisory lock keyed by the
 * target org: refuses to overwrite existing target rows unless replace is
 * true, maps natural keys to new identity IDs, checks copied counts and
 * totals against the demo before committing, and leaves the demo untouched.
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
      "SELECT pg_advisory_xact_lock(hashtext('learn-mcp-step-05-seed'), hashtext($1))",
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

    const demo = await client.query<CopyFacts>(COPY_CHECK_SQL, [DEMO_ORG_ID]);
    const demoFacts = demo.rows[0];
    if (!demoFacts || Object.values(demoFacts).some((value) => value === 0 || value === "0.00")) {
      throw new Error(
        "The demo company has no sample data to copy. Run `npm run db:migrate` first.",
      );
    }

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
       SELECT $1::text, category_name
       FROM public.categories
       WHERE org_id = $2
       ORDER BY category_name`,
      [target, DEMO_ORG_ID],
    );

    const customers = await client.query(
      `INSERT INTO public.customers (org_id, customer_name, customer_email, customer_city)
       SELECT $1::text, customer_name, customer_email, customer_city
       FROM public.customers
       WHERE org_id = $2
       ORDER BY customer_email`,
      [target, DEMO_ORG_ID],
    );

    // Products, orders and order items map the demo's identity IDs through
    // natural keys to the new IDs created for the target.
    const products = await client.query(
      `INSERT INTO public.products (org_id, product_name, category_id, unit_price)
       SELECT $1::text, p.product_name, target_category.category_id, p.unit_price
       FROM public.products p
       JOIN public.categories source_category
         ON source_category.org_id = p.org_id
        AND source_category.category_id = p.category_id
       JOIN public.categories target_category
         ON target_category.org_id = $1
        AND target_category.category_name = source_category.category_name
       WHERE p.org_id = $2
       ORDER BY p.product_name`,
      [target, DEMO_ORG_ID],
    );

    const orders = await client.query(
      `INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
       SELECT $1::text, o.order_id, o.order_date, target_customer.customer_id
       FROM public.orders o
       JOIN public.customers source_customer
         ON source_customer.org_id = o.org_id
        AND source_customer.customer_id = o.customer_id
       JOIN public.customers target_customer
         ON target_customer.org_id = $1
        AND target_customer.customer_email = source_customer.customer_email
       WHERE o.org_id = $2
       ORDER BY o.order_id`,
      [target, DEMO_ORG_ID],
    );

    const orderItems = await client.query(
      `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1::text, oi.order_id, target_product.product_id, oi.quantity, oi.unit_price
       FROM public.order_items oi
       JOIN public.products source_product
         ON source_product.org_id = oi.org_id
        AND source_product.product_id = oi.product_id
       JOIN public.products target_product
         ON target_product.org_id = $1
        AND target_product.product_name = source_product.product_name
       WHERE oi.org_id = $2
       ORDER BY oi.order_id, source_product.product_name`,
      [target, DEMO_ORG_ID],
    );

    const flatSales = await client.query(
      `INSERT INTO staging.flat_sales
         (org_id, order_id, order_date, customer_name, customer_email, customer_city,
          product_name, product_category, unit_price, quantity)
       SELECT $1::text, order_id, order_date, customer_name, customer_email, customer_city,
              product_name, product_category, unit_price, quantity
       FROM staging.flat_sales
       WHERE org_id = $2
       ORDER BY row_id`,
      [target, DEMO_ORG_ID],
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

    const demoCheck = await client.query<CopyFacts>(COPY_CHECK_SQL, [DEMO_ORG_ID]);
    const targetCheck = await client.query<CopyFacts>(COPY_CHECK_SQL, [target]);
    assertCopiedFacts("Demo data changed during seed", demoCheck.rows[0], demoFacts);
    assertCopiedFacts("Seeded company copy", targetCheck.rows[0], demoFacts);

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
