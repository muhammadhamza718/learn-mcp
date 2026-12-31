import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";
import { assertConnectedDatabaseBranch, assertSafeDatabaseBranch } from "../db/branch-guard.ts";
import { DEMO_ORG_ID } from "../db/seed.ts";
import { configureSessionTimeouts } from "../db/session.ts";

const connectionString = process.env.DATABASE_URL_UNPOOLED;

function readOption(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === flag) return args[i + 1];
    if (arg?.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return undefined;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqual(actual: unknown, expected: unknown, label: string): void {
  const same =
    typeof actual === "object" && actual !== null
      ? JSON.stringify(actual) === JSON.stringify(expected)
      : Object.is(actual, expected);
  if (!same) {
    throw new Error(
      `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

interface CheckResult {
  name: string;
  ok: boolean;
}

/**
 * Runs one verification check inside a read-only transaction with the demo
 * company set as the transaction-local tenant, matching the server's
 * forTenant() helper. Every query also keeps its explicit org_id filter.
 */
async function withTenantTransaction<T>(
  client: Client,
  orgId: string,
  run: () => Promise<T>,
): Promise<T> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    return await run();
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
  }
}

async function main(client: Client, branch: string): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  async function check(name: string, run: () => Promise<string>): Promise<void> {
    try {
      const detail = await withTenantTransaction(client, DEMO_ORG_ID, run);
      results.push({ name, ok: true });
      console.log(`PASS  ${name}: ${detail}`);
    } catch (error) {
      results.push({ name, ok: false });
      console.log(`FAIL  ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  await check("branch guard", async () => `NEON_BRANCH="${branch}" is a step-06 branch`);

  await check("migrations", async () => {
    const directory = path.resolve(import.meta.dirname, "..", "db", "migrations");
    const files = (await readdir(directory)).filter((file) => file.endsWith(".sql")).sort();
    assert(files.length > 0, "no migration files found in db/migrations");
    const recorded = await client.query<{ name: string; checksum: string }>(
      "SELECT name, checksum FROM public.schema_migrations ORDER BY name",
    );
    assertEqual(
      recorded.rows.map((row) => row.name),
      files,
      "applied migration names",
    );
    const parts: string[] = [];
    for (const file of files) {
      const sql = (await readFile(path.join(directory, file), "utf8")).replace(/\r\n/g, "\n");
      const checksum = createHash("sha256").update(sql).digest("hex");
      const row = recorded.rows.find((entry) => entry.name === file);
      assertEqual(row?.checksum, checksum, `checksum for ${file}`);
      parts.push(`${file} sha256=${checksum}`);
    }
    return parts.join("; ");
  });

  await check("columns", async () => {
    const expected = [
      { column_name: "row_id", data_type: "bigint", is_nullable: "NO", is_identity: "YES" },
      { column_name: "org_id", data_type: "text", is_nullable: "NO", is_identity: "NO" },
      { column_name: "order_id", data_type: "text", is_nullable: "NO", is_identity: "NO" },
      { column_name: "order_date", data_type: "date", is_nullable: "NO", is_identity: "NO" },
      { column_name: "customer_name", data_type: "text", is_nullable: "NO", is_identity: "NO" },
      { column_name: "customer_email", data_type: "text", is_nullable: "NO", is_identity: "NO" },
      { column_name: "customer_city", data_type: "text", is_nullable: "NO", is_identity: "NO" },
      { column_name: "product_name", data_type: "text", is_nullable: "NO", is_identity: "NO" },
      { column_name: "product_category", data_type: "text", is_nullable: "NO", is_identity: "NO" },
      { column_name: "unit_price", data_type: "numeric", is_nullable: "NO", is_identity: "NO" },
      { column_name: "quantity", data_type: "integer", is_nullable: "NO", is_identity: "NO" },
    ];
    const columns = await client.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      is_identity: string;
      numeric_precision: number | null;
      numeric_scale: number | null;
    }>(
      `SELECT column_name, data_type, is_nullable, is_identity, numeric_precision, numeric_scale
       FROM information_schema.columns
       WHERE table_schema = 'staging' AND table_name = 'flat_sales'
       ORDER BY ordinal_position`,
    );
    assertEqual(
      columns.rows.map((row) => ({
        column_name: row.column_name,
        data_type: row.data_type,
        is_nullable: row.is_nullable,
        is_identity: row.is_identity,
      })),
      expected,
      "staging.flat_sales columns",
    );
    const price = columns.rows.find((row) => row.column_name === "unit_price");
    assertEqual(
      { precision: price?.numeric_precision, scale: price?.numeric_scale },
      { precision: 10, scale: 2 },
      "unit_price precision",
    );
    return "11 columns match expected names, types, NOT NULL and row_id identity; unit_price is numeric(10,2)";
  });

  await check("constraints", async () => {
    const expectedNames = [
      "flat_sales_org_id_check",
      "flat_sales_pkey",
      "flat_sales_quantity_check",
      "flat_sales_unit_price_check",
    ];
    const constraints = await client.query<{ conname: string; contype: string; def: string }>(
      `SELECT conname, contype::text AS contype, pg_get_constraintdef(oid) AS def
       FROM pg_constraint
       WHERE conrelid = 'staging.flat_sales'::regclass
         AND contype IN ('p', 'c')
       ORDER BY conname`,
    );
    assertEqual(
      constraints.rows.map((row) => row.conname),
      expectedNames,
      "staging.flat_sales constraints",
    );
    const defs = new Map(constraints.rows.map((row) => [row.conname, row]));
    assertEqual(defs.get("flat_sales_pkey")?.contype, "p", "primary key type");
    assert(
      (defs.get("flat_sales_pkey")?.def ?? "").includes("PRIMARY KEY (row_id)"),
      "primary key is row_id",
    );
    assert(
      (defs.get("flat_sales_org_id_check")?.def ?? "").includes("length(org_id) > 0"),
      "org_id length check is present",
    );
    assert(
      (defs.get("flat_sales_quantity_check")?.def ?? "").includes("quantity > 0"),
      "quantity check is present",
    );
    assert(
      (defs.get("flat_sales_unit_price_check")?.def ?? "").includes("unit_price >= "),
      "unit_price check is present",
    );
    return constraints.rows
      .map((row) => `${row.conname}: ${row.def}`)
      .join("; ");
  });

  await check("indexes", async () => {
    const indexes = await client.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef
       FROM pg_indexes
       WHERE schemaname = 'staging' AND tablename = 'flat_sales'
       ORDER BY indexname`,
    );
    const names = indexes.rows.map((row) => row.indexname);
    assert(names.includes("flat_sales_org_idx"), "flat_sales_org_idx is missing");
    const orgIndex = indexes.rows.find((row) => row.indexname === "flat_sales_org_idx");
    assert((orgIndex?.indexdef ?? "").includes("(org_id)"), "flat_sales_org_idx is not on org_id");
    return names.join(", ");
  });

  await check("dataset", async () => {
    const snapshot = await client.query(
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
    assertEqual(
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
        out_of_year: 0,
      },
      "demo dataset summary",
    );
    return "350 rows, 180 orders, 40 customers, 26 product values, 8 categories, 1,576 units, $61,426.35, 2026-01-05 to 2026-12-20";
  });

  await check("monthly revenue", async () => {
    const months = await client.query<{ month: string; revenue: string }>(
      `SELECT to_char(order_date, 'YYYY-MM') AS month,
              round(sum(unit_price * quantity), 2)::text AS revenue
       FROM staging.flat_sales
       WHERE org_id = $1
       GROUP BY 1
       ORDER BY 1`,
      [DEMO_ORG_ID],
    );
    assertEqual(
      months.rows,
      [
        { month: "2026-01", revenue: "2819.75" },
        { month: "2026-02", revenue: "3091.39" },
        { month: "2026-03", revenue: "4174.89" },
        { month: "2026-04", revenue: "4346.53" },
        { month: "2026-05", revenue: "6083.11" },
        { month: "2026-06", revenue: "3216.42" },
        { month: "2026-07", revenue: "5147.35" },
        { month: "2026-08", revenue: "6658.25" },
        { month: "2026-09", revenue: "4769.71" },
        { month: "2026-10", revenue: "5011.67" },
        { month: "2026-11", revenue: "8018.40" },
        { month: "2026-12", revenue: "8088.88" },
      ],
      "monthly revenue",
    );
    return "12 months match expected totals, sum $61,426.35";
  });

  await check("1NF anomaly (combined cell)", async () => {
    const multi = await client.query<{
      order_ids: string[];
      lines: number;
      units: number;
      revenue: string;
      categories: number;
      min_price: string;
      max_price: string;
      min_qty: number;
      max_qty: number;
    }>(
      `SELECT array_agg(DISTINCT order_id ORDER BY order_id) AS order_ids,
              count(*)::int AS lines,
              sum(quantity)::int AS units,
              round(sum(unit_price * quantity), 2)::text AS revenue,
              count(DISTINCT product_category)::int AS categories,
              min(unit_price)::text AS min_price,
              max(unit_price)::text AS max_price,
              min(quantity)::int AS min_qty,
              max(quantity)::int AS max_qty
       FROM staging.flat_sales
       WHERE org_id = $1 AND product_name = 'Desk Organizer, Pen Cup'`,
      [DEMO_ORG_ID],
    );
    assertEqual(
      multi.rows[0],
      {
        order_ids: ["SO-2026-0031", "SO-2026-0082", "SO-2026-0143"],
        lines: 3,
        units: 6,
        revenue: "108.00",
        categories: 1,
        min_price: "18.00",
        max_price: "18.00",
        min_qty: 2,
        max_qty: 2,
      },
      "combined-cell rows",
    );
    return "3 rows (SO-2026-0031, 0082, 0143), Office Supplies, 18.00 each, 6 units, $108.00";
  });

  await check("update anomaly (city drift)", async () => {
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
      [DEMO_ORG_ID, "maya.patel@example.com"],
    );
    assertEqual(
      drift.rows,
      [
        {
          customer_name: "Maya Patel",
          customer_email: "maya.patel@example.com",
          customer_city: "Columbus",
          orders: 2,
          first_order: "2026-01-19",
          last_order: "2026-02-28",
          revenue: "493.93",
        },
        {
          customer_name: "Maya Patel",
          customer_email: "maya.patel@example.com",
          customer_city: "Denver",
          orders: 2,
          first_order: "2026-09-20",
          last_order: "2026-10-09",
          revenue: "708.00",
        },
      ],
      "Maya Patel city rows",
    );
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
    assertEqual(drifted.rows[0]?.count, 1, "drifted customer count");
    return "Maya Patel has 2 Columbus orders and 2 Denver orders; 1 email has two cities";
  });

  await check("delete anomaly (sole-order customer and product)", async () => {
    const elena = await client.query<{ order_id: string }>(
      `SELECT order_id FROM staging.flat_sales
       WHERE org_id = $1 AND customer_email = 'elena.vasquez@example.com'`,
      [DEMO_ORG_ID],
    );
    assertEqual(elena.rows, [{ order_id: "SO-2026-0179" }], "Elena Vasquez rows");
    const lantern = await client.query<{ order_id: string }>(
      `SELECT order_id FROM staging.flat_sales
       WHERE org_id = $1 AND product_name = 'Portable Camp Lantern'`,
      [DEMO_ORG_ID],
    );
    assertEqual(lantern.rows, [{ order_id: "SO-2026-0180" }], "Portable Camp Lantern rows");
    return "Elena Vasquez exists only on SO-2026-0179; Portable Camp Lantern only on SO-2026-0180";
  });

  await check("normalized tables", async () => {
    const tables = await client.query<{ table_schema: string; table_name: string }>(
      `SELECT table_schema, table_name
       FROM information_schema.tables
       WHERE table_type = 'BASE TABLE'
         AND table_schema IN ('public', 'staging')
       ORDER BY table_schema, table_name`,
    );
    assertEqual(
      tables.rows,
      [
        { table_schema: "public", table_name: "categories" },
        { table_schema: "public", table_name: "customers" },
        { table_schema: "public", table_name: "order_items" },
        { table_schema: "public", table_name: "orders" },
        { table_schema: "public", table_name: "products" },
        { table_schema: "public", table_name: "schema_migrations" },
        { table_schema: "staging", table_name: "flat_sales" },
      ],
      "tables in public and staging",
    );
    const intermediate = await client.query<{ table_name: string | null }>(
      "SELECT to_regclass('staging.sales_1nf')::text AS table_name",
    );
    assertEqual(intermediate.rows[0]?.table_name, null, "staging.sales_1nf");
    return "public has categories, customers, order_items, orders, products (plus schema_migrations); staging has flat_sales only; staging.sales_1nf is gone";
  });

  await check("normalized columns", async () => {
    const columns = await client.query<{
      table_name: string;
      column_name: string;
      data_type: string;
      is_nullable: string;
      is_identity: string;
      numeric_precision: number | null;
      numeric_scale: number | null;
    }>(
      `SELECT table_name, column_name, data_type, is_nullable, is_identity,
              numeric_precision, numeric_scale
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name IN ('customers', 'categories', 'products', 'orders', 'order_items')
       ORDER BY table_name, ordinal_position`,
    );

    const columnsByTable = new Map<string, unknown[]>();
    for (const row of columns.rows) {
      const list = columnsByTable.get(row.table_name) ?? [];
      list.push({
        column_name: row.column_name,
        data_type: row.data_type,
        is_nullable: row.is_nullable,
        is_identity: row.is_identity,
      });
      columnsByTable.set(row.table_name, list);
    }
    const observed = [...columnsByTable.entries()]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([table_name, list]) => ({ table_name, columns: list }));

    assertEqual(
      observed,
      [
        {
          table_name: "categories",
          columns: [
            { column_name: "org_id", data_type: "text", is_nullable: "NO", is_identity: "NO" },
            { column_name: "category_id", data_type: "bigint", is_nullable: "NO", is_identity: "YES" },
            { column_name: "category_name", data_type: "text", is_nullable: "NO", is_identity: "NO" },
          ],
        },
        {
          table_name: "customers",
          columns: [
            { column_name: "org_id", data_type: "text", is_nullable: "NO", is_identity: "NO" },
            { column_name: "customer_id", data_type: "bigint", is_nullable: "NO", is_identity: "YES" },
            { column_name: "customer_name", data_type: "text", is_nullable: "NO", is_identity: "NO" },
            { column_name: "customer_email", data_type: "text", is_nullable: "NO", is_identity: "NO" },
            { column_name: "customer_city", data_type: "text", is_nullable: "NO", is_identity: "NO" },
          ],
        },
        {
          table_name: "order_items",
          columns: [
            { column_name: "org_id", data_type: "text", is_nullable: "NO", is_identity: "NO" },
            { column_name: "order_id", data_type: "text", is_nullable: "NO", is_identity: "NO" },
            { column_name: "product_id", data_type: "bigint", is_nullable: "NO", is_identity: "NO" },
            { column_name: "quantity", data_type: "integer", is_nullable: "NO", is_identity: "NO" },
            { column_name: "unit_price", data_type: "numeric", is_nullable: "NO", is_identity: "NO" },
          ],
        },
        {
          table_name: "orders",
          columns: [
            { column_name: "org_id", data_type: "text", is_nullable: "NO", is_identity: "NO" },
            { column_name: "order_id", data_type: "text", is_nullable: "NO", is_identity: "NO" },
            { column_name: "order_date", data_type: "date", is_nullable: "NO", is_identity: "NO" },
            { column_name: "customer_id", data_type: "bigint", is_nullable: "NO", is_identity: "NO" },
          ],
        },
        {
          table_name: "products",
          columns: [
            { column_name: "org_id", data_type: "text", is_nullable: "NO", is_identity: "NO" },
            { column_name: "product_id", data_type: "bigint", is_nullable: "NO", is_identity: "YES" },
            { column_name: "product_name", data_type: "text", is_nullable: "NO", is_identity: "NO" },
            { column_name: "unit_price", data_type: "numeric", is_nullable: "NO", is_identity: "NO" },
            { column_name: "category_id", data_type: "bigint", is_nullable: "NO", is_identity: "NO" },
          ],
        },
      ],
      "normalized table columns",
    );

    for (const tableName of ["products", "order_items"]) {
      const price = columns.rows.find(
        (row) => row.table_name === tableName && row.column_name === "unit_price",
      );
      assertEqual(
        { precision: price?.numeric_precision, scale: price?.numeric_scale },
        { precision: 10, scale: 2 },
        `${tableName}.unit_price precision`,
      );
    }
    return "22 columns across 5 tables; all NOT NULL; customer_id, product_id and category_id are bigint identity; both unit_price columns are numeric(10,2)";
  });

  await check("normalized constraints", async () => {
    const constraints = await client.query<{
      table_name: string;
      conname: string;
      contype: string;
      def: string;
    }>(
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
    const observed = constraints.rows
      .map((row) => `${row.table_name}:${row.conname}:${row.contype}`)
      .sort();
    const expected = [
      "categories:categories_category_name_check:c",
      "categories:categories_org_id_category_name_key:u",
      "categories:categories_org_id_check:c",
      "categories:categories_pkey:p",
      "customers:customers_customer_city_check:c",
      "customers:customers_customer_email_check:c",
      "customers:customers_customer_name_check:c",
      "customers:customers_org_id_check:c",
      "customers:customers_org_id_customer_email_key:u",
      "customers:customers_pkey:p",
      "order_items:order_items_order_fkey:f",
      "order_items:order_items_order_id_check:c",
      "order_items:order_items_org_id_check:c",
      "order_items:order_items_pkey:p",
      "order_items:order_items_product_fkey:f",
      "order_items:order_items_quantity_check:c",
      "order_items:order_items_unit_price_check:c",
      "orders:orders_customer_fkey:f",
      "orders:orders_order_id_check:c",
      "orders:orders_org_id_check:c",
      "orders:orders_pkey:p",
      "products:products_category_fkey:f",
      "products:products_org_id_check:c",
      "products:products_org_id_product_name_key:u",
      "products:products_pkey:p",
      "products:products_product_name_check:c",
      "products:products_unit_price_check:c",
    ].sort();
    assertEqual(observed, expected, "normalized constraints");

    const normalize = (def: string): string => def.replace(/"/g, "").replace(/\s+/g, " ").trim();
    const definition = (tableName: string, conname: string): string => {
      const row = constraints.rows.find(
        (entry) => entry.table_name === tableName && entry.conname === conname,
      );
      assert(row, `missing constraint ${conname}`);
      return normalize(row.def);
    };

    const exactDefinitions: Array<[string, string, string]> = [
      ["categories", "categories_pkey", "PRIMARY KEY (org_id, category_id)"],
      ["customers", "customers_pkey", "PRIMARY KEY (org_id, customer_id)"],
      ["orders", "orders_pkey", "PRIMARY KEY (org_id, order_id)"],
      ["products", "products_pkey", "PRIMARY KEY (org_id, product_id)"],
      ["order_items", "order_items_pkey", "PRIMARY KEY (org_id, order_id, product_id)"],
      [
        "categories",
        "categories_org_id_category_name_key",
        "UNIQUE (org_id, category_name)",
      ],
      [
        "customers",
        "customers_org_id_customer_email_key",
        "UNIQUE (org_id, customer_email)",
      ],
      ["products", "products_org_id_product_name_key", "UNIQUE (org_id, product_name)"],
      [
        "orders",
        "orders_customer_fkey",
        "FOREIGN KEY (org_id, customer_id) REFERENCES customers(org_id, customer_id)",
      ],
      [
        "products",
        "products_category_fkey",
        "FOREIGN KEY (org_id, category_id) REFERENCES categories(org_id, category_id)",
      ],
      [
        "order_items",
        "order_items_order_fkey",
        "FOREIGN KEY (org_id, order_id) REFERENCES orders(org_id, order_id)",
      ],
      [
        "order_items",
        "order_items_product_fkey",
        "FOREIGN KEY (org_id, product_id) REFERENCES products(org_id, product_id)",
      ],
    ];
    for (const [tableName, conname, expectedDef] of exactDefinitions) {
      assertEqual(definition(tableName, conname), expectedDef, `${conname} definition`);
    }

    const checkRules: Array<[RegExp, string]> = [
      [/_org_id_check$/, "~ '[^[:space:]]'"],
      [/_order_id_check$/, "~ '[^[:space:]]'"],
      [/_customer_name_check$/, "~ '[^[:space:]]'"],
      [/_customer_email_check$/, "~ '[^[:space:]]'"],
      [/_customer_city_check$/, "~ '[^[:space:]]'"],
      [/_product_name_check$/, "~ '[^[:space:]]'"],
      [/_category_name_check$/, "~ '[^[:space:]]'"],
      [/_quantity_check$/, "quantity > 0"],
      [/_unit_price_check$/, "unit_price >= "],
    ];
    const checks = constraints.rows.filter((row) => row.contype === "c");
    assertEqual(checks.length, 15, "CHECK constraint count");
    for (const row of checks) {
      const rule = checkRules.find(([pattern]) => pattern.test(row.conname));
      assert(rule, `unexpected CHECK constraint ${row.conname}`);
      const def = normalize(row.def);
      assert(def.includes(rule[1]), `${row.conname} should enforce ${rule[1]} (got ${def})`);
    }

    return "27 constraints: 5 composite PKs, 4 composite FKs, 3 composite UNIQUEs, 15 CHECKs (text checks reject blank values); every key includes org_id";
  });

  await check("normalized indexes", async () => {
    const indexes = await client.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef
       FROM pg_indexes
       WHERE schemaname = 'public'
         AND tablename IN ('customers', 'categories', 'products', 'orders', 'order_items')
       ORDER BY indexname`,
    );
    const observed = indexes.rows.map((row) => row.indexname).sort();
    assertEqual(
      observed,
      [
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
      ].sort(),
      "normalized indexes",
    );
    const definitions = new Map(indexes.rows.map((row) => [row.indexname, row.indexdef]));
    const expectedFragments: Array<[string, string[]]> = [
      ["orders_org_id_customer_id_idx", ["org_id", "customer_id"]],
      ["orders_org_id_order_date_idx", ["org_id", "order_date"]],
      ["products_org_id_category_id_idx", ["org_id", "category_id"]],
      ["order_items_org_id_product_id_idx", ["org_id", "product_id"]],
      ["customers_org_id_lower_customer_email_key", ["org_id", "lower"]],
    ];
    for (const [indexname, fragments] of expectedFragments) {
      const def = definitions.get(indexname) ?? "";
      for (const fragment of fragments) {
        assert(
          def.includes(fragment),
          `${indexname} definition should include ${fragment} (got ${def})`,
        );
      }
    }
    return "13 indexes (5 PKs + 3 UNIQUE constraints + 1 case-insensitive email unique index + 4 FK supporting/date indexes)";
  });

  await check("normalized dataset", async () => {
    const snapshot = await client.query<{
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
    assertEqual(
      snapshot.rows[0],
      {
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
      },
      "normalized demo dataset summary",
    );
    return "40 customers, 8 categories, 25 products, 180 orders, 353 order items, 1,576 units, $61,426.35, 2026-01-05 to 2026-12-20; 0 other-org rows";
  });

  await check("normalized monthly revenue", async () => {
    const months = await client.query<{ month: string; revenue: string }>(
      `SELECT to_char(o.order_date, 'YYYY-MM') AS month,
              round(sum(oi.unit_price * oi.quantity), 2)::text AS revenue
       FROM public.order_items oi
       JOIN public.orders o
         ON o.org_id = oi.org_id AND o.order_id = oi.order_id
       WHERE oi.org_id = $1
       GROUP BY 1
       ORDER BY 1`,
      [DEMO_ORG_ID],
    );
    assertEqual(
      months.rows,
      [
        { month: "2026-01", revenue: "2819.75" },
        { month: "2026-02", revenue: "3091.39" },
        { month: "2026-03", revenue: "4174.89" },
        { month: "2026-04", revenue: "4346.53" },
        { month: "2026-05", revenue: "6083.11" },
        { month: "2026-06", revenue: "3216.42" },
        { month: "2026-07", revenue: "5147.35" },
        { month: "2026-08", revenue: "6658.25" },
        { month: "2026-09", revenue: "4769.71" },
        { month: "2026-10", revenue: "5011.67" },
        { month: "2026-11", revenue: "8018.40" },
        { month: "2026-12", revenue: "8088.88" },
      ],
      "normalized monthly revenue",
    );
    return "12 months match the flat spreadsheet, sum $61,426.35";
  });

  await check("normalized split (1NF fixed)", async () => {
    const invalid = await client.query<{
      comma_products: number;
      combined_products: number;
    }>(
      `SELECT (SELECT count(*)::int FROM public.products
               WHERE org_id = $1 AND product_name LIKE '%,%') AS comma_products,
              (SELECT count(*)::int FROM public.products
               WHERE org_id = $1 AND product_name = 'Desk Organizer, Pen Cup') AS combined_products`,
      [DEMO_ORG_ID],
    );
    assertEqual(invalid.rows[0], { comma_products: 0, combined_products: 0 }, "split products");

    const productTotals = await client.query<{
      product_name: string;
      lines: number;
      units: number;
      revenue: string;
    }>(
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
    assertEqual(
      productTotals.rows,
      [
        { product_name: "Desk Organizer", lines: 28, units: 124, revenue: "2232.00" },
        { product_name: "Pen Cup", lines: 18, units: 63, revenue: "1134.00" },
      ],
      "split product totals",
    );

    const affected = await client.query<{
      lines: number;
      units: number;
      revenue: string;
      orders: number;
      products: number;
      min_qty: number;
      max_qty: number;
      min_price: string;
      max_price: string;
    }>(
      `SELECT count(*)::int AS lines,
              sum(oi.quantity)::int AS units,
              round(sum(oi.unit_price * oi.quantity), 2)::text AS revenue,
              count(DISTINCT oi.order_id)::int AS orders,
              count(DISTINCT p.product_name)::int AS products,
              min(oi.quantity)::int AS min_qty,
              max(oi.quantity)::int AS max_qty,
              min(oi.unit_price)::text AS min_price,
              max(oi.unit_price)::text AS max_price
       FROM public.order_items oi
       JOIN public.products p
         ON p.org_id = oi.org_id AND p.product_id = oi.product_id
       WHERE oi.org_id = $1
         AND oi.order_id IN ('SO-2026-0031', 'SO-2026-0082', 'SO-2026-0143')
         AND p.product_name IN ('Desk Organizer', 'Pen Cup')`,
      [DEMO_ORG_ID],
    );
    assertEqual(
      affected.rows[0],
      {
        lines: 6,
        units: 6,
        revenue: "108.00",
        orders: 3,
        products: 2,
        min_qty: 1,
        max_qty: 1,
        min_price: "18.00",
        max_price: "18.00",
      },
      "split combined orders",
    );
    return "no comma or combined product names; Desk Organizer 28 lines/124 units/$2,232.00; Pen Cup 18/63/$1,134.00; the 3 combined orders became 6 lines (1 each at $18.00)";
  });

  await check("normalized city rule (Maya Patel)", async () => {
    const maya = await client.query<{
      customer_name: string;
      customer_email: string;
      customer_city: string;
    }>(
      `SELECT customer_name, customer_email, customer_city
       FROM public.customers
       WHERE org_id = $1 AND customer_email = $2`,
      [DEMO_ORG_ID, "maya.patel@example.com"],
    );
    assertEqual(
      maya.rows,
      [
        {
          customer_name: "Maya Patel",
          customer_email: "maya.patel@example.com",
          customer_city: "Denver",
        },
      ],
      "Maya Patel customer row",
    );
    const uniqueness = await client.query<{ customers: number; emails: number }>(
      `SELECT count(*)::int AS customers, count(DISTINCT customer_email)::int AS emails
       FROM public.customers WHERE org_id = $1`,
      [DEMO_ORG_ID],
    );
    assertEqual(uniqueness.rows[0], { customers: 40, emails: 40 }, "customer uniqueness");
    return "Maya Patel is one row in Denver (latest order SO-2026-0127, 2026-10-09); 40 customers, 40 distinct emails";
  });

  await check("normalized integrity", async () => {
    const integrity = await client.query<{
      orders_without_customer: number;
      products_without_category: number;
      items_without_order: number;
      items_without_product: number;
      sale_price_differs_from_catalog: number;
    }>(
      `SELECT (SELECT count(*)::int
               FROM public.orders o
               LEFT JOIN public.customers c
                 ON c.org_id = o.org_id AND c.customer_id = o.customer_id
               WHERE o.org_id = $1 AND c.customer_id IS NULL) AS orders_without_customer,
              (SELECT count(*)::int
               FROM public.products p
               LEFT JOIN public.categories c
                 ON c.org_id = p.org_id AND c.category_id = p.category_id
               WHERE p.org_id = $1 AND c.category_id IS NULL) AS products_without_category,
              (SELECT count(*)::int
               FROM public.order_items oi
               LEFT JOIN public.orders o
                 ON o.org_id = oi.org_id AND o.order_id = oi.order_id
               WHERE oi.org_id = $1 AND o.order_id IS NULL) AS items_without_order,
              (SELECT count(*)::int
               FROM public.order_items oi
               LEFT JOIN public.products p
                 ON p.org_id = oi.org_id AND p.product_id = oi.product_id
               WHERE oi.org_id = $1 AND p.product_id IS NULL) AS items_without_product,
              (SELECT count(*)::int
               FROM public.order_items oi
               JOIN public.products p
                 ON p.org_id = oi.org_id AND p.product_id = oi.product_id
               WHERE oi.org_id = $1 AND oi.unit_price <> p.unit_price) AS sale_price_differs_from_catalog`,
      [DEMO_ORG_ID],
    );
    assertEqual(
      integrity.rows[0],
      {
        orders_without_customer: 0,
        products_without_category: 0,
        items_without_order: 0,
        items_without_product: 0,
        sale_price_differs_from_catalog: 0,
      },
      "normalized row links",
    );
    return "0 orphan rows; every order links to a customer, every product to a category, every order item to its order and product in the same org; seeded sale prices equal current catalog prices";
  });

  await check("test isolation marker", async () => {
    const schema = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count
       FROM information_schema.schemata
       WHERE schema_name = 'test_fixtures'`,
    );
    assertEqual(schema.rows[0]?.count, 0, "test_fixtures schema count on this branch");
    return "no test_fixtures schema on this branch";
  });

  await check("no stray proof/test orgs", async () => {
    const orgs = await client.query<{ orgs: string[]; stray: number }>(
      `WITH all_orgs AS (
         SELECT org_id FROM staging.flat_sales
         UNION ALL SELECT org_id FROM public.customers
         UNION ALL SELECT org_id FROM public.categories
         UNION ALL SELECT org_id FROM public.products
         UNION ALL SELECT org_id FROM public.orders
         UNION ALL SELECT org_id FROM public.order_items
       )
       SELECT coalesce(array_agg(DISTINCT org_id ORDER BY org_id), '{}') AS orgs,
              (count(*) FILTER (
                WHERE org_id LIKE 'org_test_%' OR org_id LIKE 'org_proof_%' OR org_id LIKE 'org_phase%'
              ))::int AS stray
       FROM all_orgs`,
    );
    assertEqual(orgs.rows[0]?.stray, 0, "stray proof/test org rows");
    assert(
      (orgs.rows[0]?.orgs ?? []).includes(DEMO_ORG_ID),
      "demo company rows are missing",
    );
    return `orgs on this branch: ${JSON.stringify(orgs.rows[0]?.orgs ?? [])} (checked all 6 tables); stray proof/test rows: 0`;
  });

  return results;
}

async function run(): Promise<void> {
  if (!connectionString) {
    console.error(
      'Missing DATABASE_URL_UNPOOLED. Run through "npm run db:verify" (loads .env.local) or set the env vars yourself.',
    );
    process.exitCode = 1;
    return;
  }

  let branch: string;
  try {
    branch = assertSafeDatabaseBranch({
      env: process.env,
      mode: "dev",
      allowBranch: readOption(process.argv.slice(2), "--allow-branch"),
    });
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
      const code = (error as { code?: string }).code ?? (error instanceof Error ? error.name : "unknown");
      console.error(`Could not connect to the database (${code}). Check DATABASE_URL_UNPOOLED.`);
      process.exitCode = 1;
      return;
    }
    await configureSessionTimeouts(client);
    await assertConnectedDatabaseBranch(client, {
      env: process.env,
      mode: "dev",
      allowBranch: readOption(process.argv.slice(2), "--allow-branch"),
      connectionString,
    });
    const results = await main(client, branch);
    const failed = results.filter((result) => !result.ok).length;
    console.log(`\n${results.length - failed} check(s) passed, ${failed} failed.`);
    if (failed > 0) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Verification failed.");
    process.exitCode = 1;
  } finally {
    if (connected) await client.end().catch(() => undefined);
  }
}

await run();
