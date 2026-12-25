import type { Client } from "pg";

/** Demo company loaded by the migrations. */
export const DEMO_ORG_ID = "org_demo_stockroom";

const MAX_ORG_ID_LENGTH = 128;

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
  if (trimmed === DEMO_ORG_ID) {
    throw new Error(
      `Org ${DEMO_ORG_ID} is the demo company. Choose the company that should receive the sample data.`,
    );
  }
  return trimmed;
}

/**
 * Copies the demo company's sample data into another company: the flat
 * spreadsheet (for later comparisons) and all five normalized tables.
 * Runs in one transaction: replaces any previous copy for the target org,
 * maps natural keys to the target's new identity IDs, and leaves the demo
 * company untouched. Safe to run more than once.
 */
export async function seedCompanyFromDemo(
  client: Client,
  targetOrgId: string,
): Promise<SeedResult> {
  const target = validateTargetOrgId(targetOrgId);

  await client.query("BEGIN");
  try {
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

    const demo = await client.query<{
      flat_sales: number;
      customers: number;
      categories: number;
      products: number;
      orders: number;
      order_items: number;
    }>(
      `SELECT (SELECT count(*)::int FROM staging.flat_sales WHERE org_id = $1) AS flat_sales,
              (SELECT count(*)::int FROM public.customers WHERE org_id = $1) AS customers,
              (SELECT count(*)::int FROM public.categories WHERE org_id = $1) AS categories,
              (SELECT count(*)::int FROM public.products WHERE org_id = $1) AS products,
              (SELECT count(*)::int FROM public.orders WHERE org_id = $1) AS orders,
              (SELECT count(*)::int FROM public.order_items WHERE org_id = $1) AS order_items`,
      [DEMO_ORG_ID],
    );
    const demoCounts = demo.rows[0];
    if (!demoCounts || Object.values(demoCounts).some((count) => count === 0)) {
      throw new Error(
        "The demo company has no sample data to copy. Run `npm run db:migrate` first.",
      );
    }

    // Replace any previous copy for the target, children before parents so
    // the foreign keys stay satisfied.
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

    await client.query("COMMIT");
    return {
      targetOrgId: target,
      flatSalesRowsCopied: flatSales.rowCount ?? 0,
      customersCopied: customers.rowCount ?? 0,
      categoriesCopied: categories.rowCount ?? 0,
      productsCopied: products.rowCount ?? 0,
      ordersCopied: orders.rowCount ?? 0,
      orderItemsCopied: orderItems.rowCount ?? 0,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}
