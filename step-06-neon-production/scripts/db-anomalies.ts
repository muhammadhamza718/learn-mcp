import { Client, type QueryResultRow } from "pg";
import { assertConnectedDatabaseBranch, assertSafeDatabaseBranch } from "../db/branch-guard.ts";
import { DEMO_ORG_ID } from "../db/seed.ts";
import { configureSessionTimeouts } from "../db/session.ts";

const connectionString = process.env.DATABASE_URL_UNPOOLED;

const MAYA_EMAIL = "maya.patel@example.com";
const MOVE_EMAIL = "liam.carter@example.com";
const SOLE_CUSTOMER_EMAIL = "elena.vasquez@example.com";
const SOLE_CUSTOMER_ORDER = "SO-2026-0179";
const SOLE_PRODUCT_NAME = "Portable Camp Lantern";
const SOLE_PRODUCT_ORDER = "SO-2026-0180";
const MULTI_NAME = "Desk Organizer, Pen Cup";
const MULTI_ORDER_IDS = ["SO-2026-0031", "SO-2026-0082", "SO-2026-0143"];

function assertCondition(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function assertEqual(actual: unknown, expected: unknown, label: string): void {
  const same =
    typeof actual === "object" && actual !== null
      ? JSON.stringify(actual) === JSON.stringify(expected)
      : Object.is(actual, expected);
  if (!same) {
    throw new Error(
      `Assertion failed (${label}): expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function assertRow(
  actual: QueryResultRow | undefined,
  expected: Record<string, unknown>,
  label: string,
): void {
  if (!actual) throw new Error(`Assertion failed (${label}): row missing`);
  for (const [key, value] of Object.entries(expected)) {
    assertEqual(actual[key], value, `${label}.${key}`);
  }
}

function printRows(rows: QueryResultRow[]): void {
  if (rows.length === 0) {
    console.log("  (no rows)");
    return;
  }
  const headers = Object.keys(rows[0] ?? {});
  const cells = rows.map((row) => headers.map((header) => String(row[header] ?? "")));
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...cells.map((row) => (row[index] ?? "").length)),
  );
  const format = (values: string[]) =>
    "  " + values.map((value, index) => value.padEnd(widths[index] ?? value.length)).join(" | ");
  console.log(format(headers));
  console.log("  " + widths.map((width) => "-".repeat(width)).join("-+-"));
  for (const row of cells) console.log(format(row));
}

function heading(title: string): void {
  console.log(`\n${title}`);
  console.log("-".repeat(title.length));
}

async function countRows(client: Client, where: string, params: unknown[]): Promise<number> {
  const result = await client.query<{ row_count: number }>(
    `SELECT count(*)::int AS row_count FROM staging.flat_sales WHERE org_id = $1 AND ${where}`,
    [DEMO_ORG_ID, ...params],
  );
  return result.rows[0]?.row_count ?? 0;
}

async function fingerprint(
  client: Client,
): Promise<{ rows: number; revenue: string | null; md5: string }> {
  const result = await client.query<{ rows: number; revenue: string | null; md5: string }>(
    `SELECT count(*)::int AS rows,
            round(sum(unit_price * quantity), 2)::text AS revenue,
            md5(coalesce(string_agg(row_to_json(t)::text, E'\\n' ORDER BY t.row_id), '')) AS md5
     FROM (
       SELECT row_id, org_id, order_id, order_date, customer_name, customer_email,
              customer_city, product_name, product_category, unit_price, quantity
       FROM staging.flat_sales
       WHERE org_id = $1
     ) t`,
    [DEMO_ORG_ID],
  );
  const row = result.rows[0];
  if (!row) throw new Error("Could not fingerprint the demo company's rows.");
  return row;
}

async function cityBreakdown(client: Client, email: string) {
  const result = await client.query<{ customer_city: string; lines: number; orders: number }>(
    `SELECT customer_city, count(*)::int AS lines, count(DISTINCT order_id)::int AS orders
     FROM staging.flat_sales
     WHERE org_id = $1 AND customer_email = $2
     GROUP BY customer_city
     ORDER BY customer_city`,
    [DEMO_ORG_ID, email],
  );
  return result.rows;
}

async function attemptCustomerOnlyInsert(
  client: Client,
): Promise<{ code?: string; message?: string } | null> {
  await client.query("SAVEPOINT customer_only_insert");
  try {
    await client.query(
      `INSERT INTO staging.flat_sales
         (org_id, order_id, order_date, customer_name, customer_email, customer_city,
          product_name, product_category, unit_price, quantity)
       VALUES ($1, NULL, NULL, 'Jordan Lee', 'jordan.lee@example.com', 'Austin', NULL, NULL, NULL, 1)`,
      [DEMO_ORG_ID],
    );
    return null;
  } catch (error) {
    return error as { code?: string; message?: string };
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT customer_only_insert");
  }
}

async function main(client: Client): Promise<void> {
  console.log(`staging.flat_sales anomalies (demo company: ${DEMO_ORG_ID})`);
  const before = await fingerprint(client);

  heading("0. Snapshot of the flat spreadsheet");
  const snapshot = await client.query(
    `SELECT count(*)::int AS rows,
            count(DISTINCT order_id)::int AS orders,
            count(DISTINCT customer_email)::int AS customers,
            count(DISTINCT product_name)::int AS product_values,
            count(DISTINCT product_category)::int AS categories,
            sum(quantity)::int AS units,
            round(sum(unit_price * quantity), 2)::text AS revenue,
            min(order_date)::text AS first_order,
            max(order_date)::text AS last_order
     FROM staging.flat_sales
     WHERE org_id = $1`,
    [DEMO_ORG_ID],
  );
  assertRow(
    snapshot.rows[0],
    {
      rows: 350,
      orders: 180,
      customers: 40,
      product_values: 26,
      categories: 8,
      units: 1576,
      revenue: "61426.35",
      first_order: "2026-01-05",
      last_order: "2026-12-20",
    },
    "snapshot",
  );
  printRows(snapshot.rows);

  heading("1. 1NF anomaly - several products in one cell");
  const multi = await client.query(
    `SELECT order_id, order_date::text, customer_name, product_name, product_category,
            unit_price::text, quantity
     FROM staging.flat_sales
     WHERE org_id = $1 AND product_name = $2
     ORDER BY order_id`,
    [DEMO_ORG_ID, MULTI_NAME],
  );
  assertEqual(
    multi.rows.map((row) => row.order_id),
    MULTI_ORDER_IDS,
    "combined-cell order IDs",
  );
  for (const row of multi.rows) {
    assertRow(
      row,
      {
        product_name: MULTI_NAME,
        product_category: "Office Supplies",
        unit_price: "18.00",
        quantity: 2,
      },
      `combined-cell row ${String(row.order_id)}`,
    );
  }
  printRows(multi.rows);

  const multiTotal = await client.query(
    `SELECT count(*)::int AS lines,
            sum(quantity)::int AS units,
            round(sum(unit_price * quantity), 2)::text AS revenue
     FROM staging.flat_sales
     WHERE org_id = $1 AND product_name = $2`,
    [DEMO_ORG_ID, MULTI_NAME],
  );
  assertRow(
    multiTotal.rows[0],
    { lines: 3, units: 6, revenue: "108.00" },
    "combined-cell total",
  );
  console.log(
    `\n  '${MULTI_NAME}' is grouped as its own product: ${multi.rows.length} lines, 6 units, $108.00.`,
  );

  const comparison = await client.query(
    `SELECT product_name,
            count(*)::int AS lines,
            sum(quantity)::int AS units,
            round(sum(unit_price * quantity), 2)::text AS revenue
     FROM staging.flat_sales
     WHERE org_id = $1 AND product_name IN ($2, 'Desk Organizer', 'Pen Cup')
     GROUP BY product_name
     ORDER BY product_name`,
    [DEMO_ORG_ID, MULTI_NAME],
  );
  const combinedRow = comparison.rows.find((row) => row.product_name === MULTI_NAME);
  assertRow(combinedRow, { lines: 3, units: 6, revenue: "108.00" }, "combined product grouping");
  for (const realName of ["Desk Organizer", "Pen Cup"]) {
    const realRow = comparison.rows.find((row) => row.product_name === realName);
    assertCondition(realRow && Number(realRow.lines) > 0, `${realName} has its own sales rows`);
  }
  console.log("  The two real products do not include those 3 sales in their own totals:");
  printRows(comparison.rows);

  const topProducts = await client.query(
    `SELECT product_name,
            sum(quantity)::int AS units,
            round(sum(unit_price * quantity), 2)::text AS revenue
     FROM staging.flat_sales
     WHERE org_id = $1
     GROUP BY product_name
     ORDER BY sum(unit_price * quantity) DESC, product_name
     LIMIT 8`,
    [DEMO_ORG_ID],
  );
  assertCondition(topProducts.rows.length === 8, "top products returns 8 rows");
  console.log("\n  Top 8 products grouped by product_name:");
  printRows(topProducts.rows);

  heading("2. Update anomaly - the same customer, two cities");
  const drift = await client.query(
    `SELECT customer_name, customer_email, customer_city,
            count(DISTINCT order_id)::int AS orders,
            min(order_date)::text AS first_order,
            max(order_date)::text AS last_order,
            round(sum(unit_price * quantity), 2)::text AS revenue
     FROM staging.flat_sales
     WHERE org_id = $1 AND customer_email = $2
     GROUP BY customer_name, customer_email, customer_city
     ORDER BY first_order`,
    [DEMO_ORG_ID, MAYA_EMAIL],
  );
  assertEqual(drift.rows.length, 2, "Maya city rows");
  assertRow(
    drift.rows[0],
    {
      customer_name: "Maya Patel",
      customer_email: MAYA_EMAIL,
      customer_city: "Columbus",
      orders: 2,
      first_order: "2026-01-19",
      last_order: "2026-02-28",
      revenue: "493.93",
    },
    "Maya Columbus row",
  );
  assertRow(
    drift.rows[1],
    {
      customer_name: "Maya Patel",
      customer_email: MAYA_EMAIL,
      customer_city: "Denver",
      orders: 2,
      first_order: "2026-09-20",
      last_order: "2026-10-09",
      revenue: "708.00",
    },
    "Maya Denver row",
  );
  printRows(drift.rows);

  const drifted = await client.query<{ count: number }>(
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
  assertEqual(drifted.rows[0]?.count, 1, "customers with more than one city");
  console.log("  Customers whose rows disagree on city: 1 (Maya Patel).");

  console.log(
    `\n  Now suppose ${MOVE_EMAIL} moves and one order is updated (inside a transaction, then rolled back):`,
  );
  const liamBefore = await cityBreakdown(client, MOVE_EMAIL);
  assertEqual(liamBefore.length, 1, "Liam city rows before update");
  assertCondition(liamBefore[0]?.customer_city === "Portland", "Liam lives in Portland before the update");
  const liamOrdersBefore = liamBefore[0]?.orders ?? 0;
  assertCondition(liamOrdersBefore >= 2, "Liam has at least two orders before the update");

  await client.query("SAVEPOINT liam_move_demo");
  try {
    const target = await client.query<{
      order_id: string;
      customer_name: string;
    }>(
      `SELECT min(order_id) AS order_id, min(customer_name) AS customer_name
       FROM staging.flat_sales
       WHERE org_id = $1 AND customer_email = $2`,
      [DEMO_ORG_ID, MOVE_EMAIL],
    );
    const row = target.rows[0];
    if (!row) throw new Error("Demo data is missing the move example.");
    console.log(
      `  Updating only order ${row.order_id} of ${row.customer_name} (${row.customer_name} currently lives in Portland):`,
    );
    const updated = await client.query(
      `UPDATE staging.flat_sales
       SET customer_city = 'Seattle'
       WHERE org_id = $1 AND customer_email = $2 AND order_id = $3`,
      [DEMO_ORG_ID, MOVE_EMAIL, row.order_id],
    );
    assertCondition((updated.rowCount ?? 0) >= 1, "the one-order update changed at least one row");
    console.log(`  rows updated: ${updated.rowCount}`);
    const after = await cityBreakdown(client, MOVE_EMAIL);
    assertEqual(after.length, 2, "Liam city rows after partial update");
    assertCondition(after.some((city) => city.customer_city === "Portland"), "Portland rows remain");
    const seattle = after.find((city) => city.customer_city === "Seattle");
    const portland = after.find((city) => city.customer_city === "Portland");
    assertEqual(seattle?.orders, 1, "Seattle orders after partial update");
    assertEqual(portland?.orders, liamOrdersBefore - 1, "Portland orders after partial update");
    console.log(`  ${row.customer_name}'s rows now say:`);
    printRows(after as unknown as QueryResultRow[]);
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT liam_move_demo");
  }
  const liamAfter = await cityBreakdown(client, MOVE_EMAIL);
  assertEqual(liamAfter.length, 1, "Liam city rows after rollback");
  assertEqual(liamAfter[0]?.customer_city, "Portland", "Liam city after rollback");
  assertEqual(liamAfter[0]?.orders, liamOrdersBefore, "Liam orders after rollback");
  console.log("  (rolled back; Liam is back in one city)");

  heading("3. Insert anomaly - a customer cannot exist without an order");
  console.log("  Trying to add a new customer with no order yet:");
  const insertError = await attemptCustomerOnlyInsert(client);
  assertCondition(
    insertError !== null,
    "the insert anomaly did not happen: inserting a customer with no order succeeded",
  );
  assertEqual(insertError.code, "23502", "insert error code");
  assertCondition(
    (insertError.message ?? "").includes('column "order_id"'),
    `insert error names order_id (got: ${insertError.message ?? ""})`,
  );
  console.log(`  Insert failed: [${insertError.code}] ${insertError.message}`);
  console.log(
    "  To save Jordan Lee you would have to invent an order and a product, and a product cannot be added until someone orders it.",
  );

  heading("4. Delete anomaly - deleting an order erases a customer and a product");
  const customerBefore = await countRows(client, "customer_email = $2", [SOLE_CUSTOMER_EMAIL]);
  const productBefore = await countRows(client, "product_name = $2", [SOLE_PRODUCT_NAME]);
  assertEqual(customerBefore, 1, "sole-order customer rows before delete");
  assertEqual(productBefore, 1, "sole-order product rows before delete");

  const elenaOrder = await client.query<{ order_id: string }>(
    `SELECT order_id FROM staging.flat_sales
     WHERE org_id = $1 AND customer_email = $2`,
    [DEMO_ORG_ID, SOLE_CUSTOMER_EMAIL],
  );
  assertEqual(
    elenaOrder.rows.map((row) => row.order_id),
    [SOLE_CUSTOMER_ORDER],
    "sole-order customer's order ID",
  );
  const lanternOrder = await client.query<{ order_id: string }>(
    `SELECT order_id FROM staging.flat_sales
     WHERE org_id = $1 AND product_name = $2`,
    [DEMO_ORG_ID, SOLE_PRODUCT_NAME],
  );
  assertEqual(
    lanternOrder.rows.map((row) => row.order_id),
    [SOLE_PRODUCT_ORDER],
    "sole-order product's order ID",
  );

  await client.query("SAVEPOINT delete_anomaly_demo");
  try {
    const deletedCustomer = await client.query(
      "DELETE FROM staging.flat_sales WHERE org_id = $1 AND order_id = $2",
      [DEMO_ORG_ID, SOLE_CUSTOMER_ORDER],
    );
    const customerAfter = await countRows(client, "customer_email = $2", [SOLE_CUSTOMER_EMAIL]);
    assertEqual(deletedCustomer.rowCount, 1, "deleted customer-order rows");
    assertEqual(customerAfter, 0, "sole-order customer rows after delete");
    console.log(
      `  ${SOLE_CUSTOMER_EMAIL}: rows before=${customerBefore}, deleted with order ${SOLE_CUSTOMER_ORDER}=${deletedCustomer.rowCount}, rows after=${customerAfter}`,
    );

    const deletedProduct = await client.query(
      "DELETE FROM staging.flat_sales WHERE org_id = $1 AND order_id = $2",
      [DEMO_ORG_ID, SOLE_PRODUCT_ORDER],
    );
    const productAfter = await countRows(client, "product_name = $2", [SOLE_PRODUCT_NAME]);
    assertEqual(deletedProduct.rowCount, 1, "deleted product-order rows");
    assertEqual(productAfter, 0, "sole-order product rows after delete");
    console.log(
      `  '${SOLE_PRODUCT_NAME}': rows before=${productBefore}, deleted with order ${SOLE_PRODUCT_ORDER}=${deletedProduct.rowCount}, rows after=${productAfter}`,
    );
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT delete_anomaly_demo");
  }
  const restored = await countRows(client, "true", []);
  assertEqual(restored, 350, "rows after rollback");
  console.log(`  (rolled back) total rows for the demo company are back to ${restored}`);

  const after = await fingerprint(client);
  assertEqual(after, before, "demo table fingerprint after all demos");
  console.log(
    `\nIntegrity: demo table fingerprint unchanged before/after (rows=${after.rows}, revenue=${after.revenue}, md5=${after.md5}).`,
  );
  console.log("All anomaly checks passed.");
}

async function run(): Promise<void> {
  if (!connectionString) {
    console.error(
      'Missing DATABASE_URL_UNPOOLED. Run this through "npm run db:demo:anomalies", which loads .env.local.',
    );
    process.exitCode = 1;
    return;
  }

  try {
    assertSafeDatabaseBranch({ env: process.env, mode: "dev" });
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Unsafe database branch.");
    process.exitCode = 1;
    return;
  }

  const client = new Client({ connectionString });
  client.on("error", (error) => {
    const code = (error as { code?: string }).code ?? error.name;
    console.error("Database client error:", code);
  });

  let connected = false;
  try {
    try {
      await client.connect();
      connected = true;
    } catch (error) {
      const code = (error as { code?: unknown }).code ?? (error instanceof Error ? error.name : "unknown");
      console.error(`Could not connect to the database (${String(code)}). Check DATABASE_URL_UNPOOLED.`);
      process.exitCode = 1;
      return;
    }
    await configureSessionTimeouts(client);
    await assertConnectedDatabaseBranch(client, {
      env: process.env,
      mode: "dev",
      connectionString,
    });
    // Run every demo query and savepoint inside one transaction with the demo
    // company set as the transaction-local tenant. The outer transaction is
    // always rolled back, so the demo data is never changed.
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [DEMO_ORG_ID]);
      await main(client);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Anomaly demo failed.");
    process.exitCode = 1;
  } finally {
    if (connected) await client.end().catch(() => undefined);
  }
}

await run();
