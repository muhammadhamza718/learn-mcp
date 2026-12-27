import { env } from "cloudflare:workers";
import type { AuthInfo, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withReadOnlyDatabase } from "./db";
import { identityFromAuthInfo } from "./request-identity";
import {
  SALES_QUESTION_DEFINITIONS,
  salesQuestionSchema,
  type SalesQuestion,
} from "./sales-questions";
import { databaseToolError, toolError, type ToolErrorResult } from "./tool-result";

const SALES_TABLES = [
  { schema: "public", name: "customers" },
  { schema: "public", name: "categories" },
  { schema: "public", name: "products" },
  { schema: "public", name: "orders" },
  { schema: "public", name: "order_items" },
  { schema: "staging", name: "flat_sales" },
] as const;

const SALES_TABLE_FILTER = [
  "('public', 'customers')",
  "('public', 'categories')",
  "('public', 'products')",
  "('public', 'orders')",
  "('public', 'order_items')",
  "('staging', 'flat_sales')",
].join(", ");

const ROW_CAPS: Record<SalesQuestion, number> = {
  monthly_revenue: 12,
  monthly_growth: 12,
  top_products: 10,
  top_categories: 10,
  best_customers: 10,
  top_customers_by_month: 36,
  sales_by_city: 10,
  largest_orders: 10,
  repeat_customer_rate: 1,
  sales_by_weekday: 7,
};

const MAX_DIFFERENCES = 50;
const MAX_UNMATCHED_FLAT_PRODUCTS = 50;
const MAX_CITY_DRIFT_CUSTOMERS = 50;
const MAX_FLAT_CITIES_PER_DRIFT_CUSTOMER = 10;

const cellValueSchema = z.union([z.string(), z.number().int(), z.null()]);
const salesRowSchema = z.record(z.string(), cellValueSchema);
type SalesRow = z.infer<typeof salesRowSchema>;

const schemaColumnSchema = z.object({
  name: z.string(),
  dataType: z.string(),
  nullable: z.boolean(),
  identity: z.boolean(),
  primaryKey: z.boolean(),
});
const schemaUniqueKeySchema = z.object({
  name: z.string(),
  columns: z.array(z.string()),
});
const schemaForeignKeySchema = z.object({
  name: z.string(),
  columns: z.array(z.string()),
  references: z.object({
    table: z.string(),
    columns: z.array(z.string()),
  }),
});
const schemaTableSchema = z.object({
  table: z.string(),
  columns: z.array(schemaColumnSchema),
  primaryKey: z.array(z.string()),
  uniqueKeys: z.array(schemaUniqueKeySchema),
  foreignKeys: z.array(schemaForeignKeySchema),
});
const describeSchemaOutputSchema = z.object({
  tables: z.array(schemaTableSchema),
});
type DescribeSchemaOutput = z.infer<typeof describeSchemaOutputSchema>;

const answerOutputSchema = z.object({
  question: salesQuestionSchema,
  columns: z.array(z.string()),
  rows: z.array(salesRowSchema),
  rowCount: z.number().int().nonnegative(),
});
type AnswerOutput = z.infer<typeof answerOutputSchema>;

const comparisonDifferenceSchema = z.object({
  key: z.string(),
  flat: salesRowSchema.nullable(),
  normalized: salesRowSchema.nullable(),
  changedFields: z.array(z.string()),
});

const unmatchedFlatProductSchema = z.object({
  productName: z.string(),
  orders: z.number().int().nonnegative(),
  units: z.number().int().nonnegative(),
  revenue: z.string(),
});
const unmatchedFlatProductSqlRowSchema = unmatchedFlatProductSchema.extend({
  totalCount: z.number().int().nonnegative(),
});

const cityDriftFlatCitySchema = z.object({
  city: z.string(),
  orders: z.number().int().nonnegative(),
});
const cityDriftCustomerSchema = z.object({
  customerName: z.string(),
  customerEmail: z.string(),
  currentCity: z.string(),
  flatCityCount: z.number().int().positive(),
  flatCities: z.array(cityDriftFlatCitySchema).min(1).max(MAX_FLAT_CITIES_PER_DRIFT_CUSTOMER),
});
const cityDriftSqlRowSchema = cityDriftCustomerSchema.extend({
  totalCount: z.number().int().nonnegative(),
});

const totalsRowSchema = z.object({
  flatLines: z.number().int().nonnegative(),
  normalizedLines: z.number().int().nonnegative(),
  flatOrders: z.number().int().nonnegative(),
  normalizedOrders: z.number().int().nonnegative(),
  flatUnits: z.number().int().nonnegative(),
  normalizedUnits: z.number().int().nonnegative(),
  flatRevenue: z.string(),
  normalizedRevenue: z.string(),
});
const totalsSchema = totalsRowSchema.extend({
  reconciles: z.boolean(),
});

const compareDesignsOutputSchema = z.object({
  question: salesQuestionSchema,
  match: z.boolean(),
  differenceCount: z.number().int().nonnegative(),
  flatRowCount: z.number().int().nonnegative(),
  normalizedRowCount: z.number().int().nonnegative(),
  differences: z.array(comparisonDifferenceSchema),
  anomalies: z.object({
    unmatchedFlatProducts: z.array(unmatchedFlatProductSchema).max(MAX_UNMATCHED_FLAT_PRODUCTS),
    unmatchedFlatProductsTotal: z.number().int().nonnegative(),
    cityDrift: z.array(cityDriftCustomerSchema).max(MAX_CITY_DRIFT_CUSTOMERS),
    cityDriftTotal: z.number().int().nonnegative(),
    totals: totalsSchema,
  }),
});
type CompareDesignsOutput = z.infer<typeof compareDesignsOutputSchema>;

const SCHEMA_COLUMNS_SQL = `
  SELECT n.nspname AS table_schema,
         c.relname AS table_name,
         a.attname AS column_name,
         format_type(a.atttypid, a.atttypmod) AS data_type,
         NOT a.attnotnull AS nullable,
         (a.attidentity IN ('a', 'd')) AS identity,
         EXISTS (
           SELECT 1
           FROM pg_constraint p
           WHERE p.conrelid = c.oid
             AND p.contype = 'p'
             AND a.attnum = ANY (p.conkey)
         ) AS primary_key
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE a.attnum > 0
    AND NOT a.attisdropped
    AND (n.nspname, c.relname) IN (${SALES_TABLE_FILTER})
  ORDER BY n.nspname, c.relname, a.attnum`;

const SCHEMA_CONSTRAINTS_SQL = `
  SELECT n.nspname AS table_schema,
         c.relname AS table_name,
         con.conname AS constraint_name,
         con.contype::text AS constraint_type,
         array_to_json(array_agg(a.attname ORDER BY k.ord)) AS column_names
  FROM pg_constraint con
  JOIN pg_class c ON c.oid = con.conrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
  JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
  WHERE con.contype IN ('p', 'u')
    AND (n.nspname, c.relname) IN (${SALES_TABLE_FILTER})
  GROUP BY n.nspname, c.relname, con.conname, con.contype
  ORDER BY n.nspname, c.relname, con.contype, con.conname`;

const SCHEMA_FOREIGN_KEYS_SQL = `
  SELECT n.nspname AS table_schema,
         c.relname AS table_name,
         con.conname AS constraint_name,
         rn.nspname AS referenced_schema,
         rc.relname AS referenced_table,
         array_to_json(array_agg(a.attname ORDER BY k.ord)) AS column_names,
         array_to_json(array_agg(ra.attname ORDER BY k.ord)) AS referenced_column_names
  FROM pg_constraint con
  JOIN pg_class c ON c.oid = con.conrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_class rc ON rc.oid = con.confrelid
  JOIN pg_namespace rn ON rn.oid = rc.relnamespace
  CROSS JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY AS k(attnum, ref_attnum, ord)
  JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
  JOIN pg_attribute ra ON ra.attrelid = con.confrelid AND ra.attnum = k.ref_attnum
  WHERE con.contype = 'f'
    AND (n.nspname, c.relname) IN (${SALES_TABLE_FILTER})
  GROUP BY n.nspname, c.relname, con.conname, rn.nspname, rc.relname
  ORDER BY n.nspname, c.relname, con.conname`;

const UNMATCHED_FLAT_PRODUCTS_SQL = `
  SELECT fs.product_name AS "productName",
         count(DISTINCT fs.order_id)::int AS orders,
         sum(fs.quantity)::int AS units,
         round(sum(fs.unit_price * fs.quantity), 2)::text AS revenue,
         (count(*) OVER ())::int AS "totalCount"
  FROM staging.flat_sales fs
  WHERE fs.org_id = $1
    AND NOT EXISTS (
      SELECT 1
      FROM public.products p
      WHERE p.org_id = fs.org_id
        AND p.product_name = fs.product_name
    )
  GROUP BY fs.product_name
  ORDER BY sum(fs.unit_price * fs.quantity) DESC, fs.product_name ASC
  LIMIT ${MAX_UNMATCHED_FLAT_PRODUCTS}`;

const CITY_DRIFT_SQL = `
  WITH per_city AS (
    SELECT c.customer_name AS customer_name,
           c.customer_email AS customer_email,
           c.customer_city AS current_city,
           fs.customer_city AS flat_city,
           count(DISTINCT fs.order_id)::int AS orders
    FROM staging.flat_sales fs
    JOIN public.customers c
      ON c.org_id = fs.org_id
     AND lower(c.customer_email) = lower(fs.customer_email)
    WHERE fs.org_id = $1
    GROUP BY c.customer_name, c.customer_email, c.customer_city, fs.customer_city
  ),
  drifting AS (
    SELECT customer_name,
           customer_email,
           current_city,
           count(*)::int AS flat_city_count,
           sum(orders)::int AS total_orders
    FROM per_city
    GROUP BY customer_name, customer_email, current_city
    HAVING count(*) > 1
  ),
  ranked AS (
    SELECT customer_name,
           customer_email,
           current_city,
           flat_city_count,
           total_orders,
           (count(*) OVER ())::int AS total_count
    FROM drifting
  )
  SELECT rc.customer_name AS "customerName",
         rc.customer_email AS "customerEmail",
         rc.current_city AS "currentCity",
         rc.flat_city_count AS "flatCityCount",
         rc.total_count AS "totalCount",
         coalesce(city_list.flat_cities, '[]'::jsonb) AS "flatCities"
  FROM ranked rc
  LEFT JOIN LATERAL (
    SELECT jsonb_agg(
             jsonb_build_object('city', pc.flat_city, 'orders', pc.orders)
             ORDER BY pc.orders DESC, pc.flat_city ASC
           ) AS flat_cities
    FROM (
      SELECT flat_city, orders
      FROM per_city
      WHERE customer_email = rc.customer_email
      ORDER BY orders DESC, flat_city ASC
      LIMIT ${MAX_FLAT_CITIES_PER_DRIFT_CUSTOMER}
    ) pc
  ) city_list ON true
  ORDER BY rc.total_orders DESC, rc.customer_email ASC
  LIMIT ${MAX_CITY_DRIFT_CUSTOMERS}`;

const TOTALS_SQL = `
  SELECT
    (SELECT count(*)::int FROM staging.flat_sales WHERE org_id = $1) AS "flatLines",
    (SELECT count(*)::int FROM public.order_items WHERE org_id = $1) AS "normalizedLines",
    (SELECT count(DISTINCT order_id)::int FROM staging.flat_sales WHERE org_id = $1) AS "flatOrders",
    (SELECT count(*)::int FROM public.orders WHERE org_id = $1) AS "normalizedOrders",
    (SELECT coalesce(sum(quantity), 0)::int FROM staging.flat_sales WHERE org_id = $1) AS "flatUnits",
    (SELECT coalesce(sum(quantity), 0)::int FROM public.order_items WHERE org_id = $1) AS "normalizedUnits",
    (SELECT CASE WHEN sum(unit_price * quantity) IS NULL THEN '0.00'
                 ELSE round(sum(unit_price * quantity), 2)::text END
       FROM staging.flat_sales WHERE org_id = $1) AS "flatRevenue",
    (SELECT CASE WHEN sum(unit_price * quantity) IS NULL THEN '0.00'
                 ELSE round(sum(unit_price * quantity), 2)::text END
       FROM public.order_items WHERE org_id = $1) AS "normalizedRevenue"`;

type SchemaColumnRow = {
  table_schema: string;
  table_name: string;
  column_name: string;
  data_type: string;
  nullable: boolean;
  identity: boolean;
  primary_key: boolean;
};

type SchemaConstraintRow = {
  table_schema: string;
  table_name: string;
  constraint_name: string;
  constraint_type: string;
  column_names: string[];
};

type SchemaForeignKeyRow = {
  table_schema: string;
  table_name: string;
  constraint_name: string;
  referenced_schema: string;
  referenced_table: string;
  column_names: string[];
  referenced_column_names: string[];
};

type SalesAccess =
  | { kind: "ok"; orgId: string }
  | { kind: "error"; result: ToolErrorResult };

function salesAccess(authInfo: AuthInfo | undefined): SalesAccess {
  const identity = identityFromAuthInfo(authInfo);
  if (identity.role !== "member" && identity.role !== "admin") {
    return {
      kind: "error",
      result: toolError("The sales tools are available only to current company members."),
    };
  }
  return { kind: "ok", orgId: identity.orgId };
}

function validateQuestionRows(question: SalesQuestion, rawRows: unknown[]): SalesRow[] {
  const definition = SALES_QUESTION_DEFINITIONS[question];
  const rows = rawRows.map((raw) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new Error("A sales query returned an unexpected row shape.");
    }
    const record = raw as Record<string, unknown>;
    const keys = Object.keys(record);
    if (
      keys.length !== definition.columns.length ||
      definition.columns.some((column) => !(column in record))
    ) {
      throw new Error("A sales query returned unexpected columns.");
    }
    return salesRowSchema.parse(record);
  });
  if (rows.length > ROW_CAPS[question]) {
    throw new Error("A sales query returned more rows than its cap.");
  }
  return rows;
}

function buildSchemaTables(
  columnRows: SchemaColumnRow[],
  constraintRows: SchemaConstraintRow[],
  foreignKeyRows: SchemaForeignKeyRow[],
): DescribeSchemaOutput {
  const tables = SALES_TABLES.map(({ schema, name }) => {
    const table = `${schema}.${name}`;
    const columns = columnRows
      .filter((row) => row.table_schema === schema && row.table_name === name)
      .map((row) => ({
        name: row.column_name,
        dataType: row.data_type,
        nullable: row.nullable,
        identity: row.identity,
        primaryKey: row.primary_key,
      }));
    if (columns.length === 0) {
      throw new Error(`Sales table ${table} was not found.`);
    }
    const constraints = constraintRows.filter(
      (row) => row.table_schema === schema && row.table_name === name,
    );
    const primary = constraints.find((row) => row.constraint_type === "p");
    const uniqueKeys = constraints
      .filter((row) => row.constraint_type === "u")
      .map((row) => ({ name: row.constraint_name, columns: row.column_names }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const foreignKeys = foreignKeyRows
      .filter((row) => row.table_schema === schema && row.table_name === name)
      .map((row) => ({
        name: row.constraint_name,
        columns: row.column_names,
        references: {
          table: `${row.referenced_schema}.${row.referenced_table}`,
          columns: row.referenced_column_names,
        },
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return {
      table,
      columns,
      primaryKey: primary?.column_names ?? [],
      uniqueKeys,
      foreignKeys,
    };
  });
  return describeSchemaOutputSchema.parse({ tables });
}

function escapeCell(value: unknown): string {
  if (value === null || value === undefined) return "n/a";
  return String(value).replaceAll("|", "\\|").replaceAll("\n", " ");
}

function markdownTable(columns: readonly string[], rows: SalesRow[]): string {
  const header = `| ${columns.join(" | ")} |`;
  const divider = `| ${columns.map(() => "---").join(" | ")} |`;
  const body = rows.map(
    (row) => `| ${columns.map((column) => escapeCell(row[column])).join(" | ")} |`,
  );
  return [header, divider, ...body].join("\n");
}

function describeSchemaText(output: DescribeSchemaOutput): string {
  const lines = [`Sales schema (${output.tables.length} tables):`];
  for (const table of output.tables) {
    const columns = table.columns
      .map(
        (column) =>
          `${column.name} ${column.dataType}${column.nullable ? " null" : " not null"}` +
          `${column.identity ? " identity" : ""}${column.primaryKey ? " PK" : ""}`,
      )
      .join(", ");
    const keys = [
      `PK (${table.primaryKey.join(", ")})`,
      ...table.uniqueKeys.map((key) => `UNIQUE ${key.name} (${key.columns.join(", ")})`),
      ...table.foreignKeys.map(
        (key) =>
          `FK ${key.name} (${key.columns.join(", ")}) -> ${key.references.table} (${key.references.columns.join(", ")})`,
      ),
    ];
    lines.push(`- ${table.table}: ${columns}; ${keys.join("; ")}`);
  }
  return lines.join("\n");
}

function answerText(output: AnswerOutput): string {
  const definition = SALES_QUESTION_DEFINITIONS[output.question];
  if (output.rows.length === 0) {
    return `No sales data yet for your company. ${definition.summary}`;
  }
  return [
    definition.summary,
    "",
    markdownTable(output.columns, output.rows),
    "",
    `${output.rowCount} row${output.rowCount === 1 ? "" : "s"}, scoped to your company.`,
  ].join("\n");
}

function cappedCountText(total: number, shown: number): string {
  return total > shown ? `${total} total, showing ${shown}` : `${total}`;
}

function anomaliesText(anomalies: CompareDesignsOutput["anomalies"]): string {
  const products = anomalies.unmatchedFlatProducts;
  const drift = anomalies.cityDrift;
  const totals = anomalies.totals;
  const productText =
    anomalies.unmatchedFlatProductsTotal === 0
      ? "none"
      : `${cappedCountText(anomalies.unmatchedFlatProductsTotal, products.length)} (${products
          .slice(0, 3)
          .map(
            (product) =>
              `${product.productName}: ${product.orders} orders, ${product.units} units, revenue ${product.revenue}`,
          )
          .join("; ")}${products.length > 3 ? "; ..." : ""})`;
  const driftText =
    anomalies.cityDriftTotal === 0
      ? "none"
      : `${cappedCountText(anomalies.cityDriftTotal, drift.length)} (${drift
          .slice(0, 3)
          .map((customer) => {
            const cities = customer.flatCities
              .map((city) => `${city.city} (${city.orders} orders)`)
              .join(", ");
            const truncated =
              customer.flatCities.length < customer.flatCityCount
                ? `; showing ${customer.flatCities.length} of ${customer.flatCityCount} flat cities`
                : "";
            return `${customer.customerName}: ${cities}; current ${customer.currentCity}${truncated}`;
          })
          .join("; ")}${drift.length > 3 ? "; ..." : ""})`;
  const totalsText =
    `totals ${totals.reconciles ? "reconcile on orders, units and revenue" : "do not reconcile"}: ` +
    `${totals.flatLines} flat lines vs ${totals.normalizedLines} order items; ` +
    `orders ${totals.flatOrders} vs ${totals.normalizedOrders}; ` +
    `units ${totals.flatUnits} vs ${totals.normalizedUnits}; ` +
    `revenue ${totals.flatRevenue} vs ${totals.normalizedRevenue}`;
  return `Anomalies: unmatched flat products: ${productText}; city drift: ${driftText}; ${totalsText}.`;
}

function compareDesignsText(output: CompareDesignsOutput): string {
  const lines: string[] = [];
  if (output.flatRowCount === 0 && output.normalizedRowCount === 0) {
    lines.push("No sales data yet for your company.");
  }
  lines.push(
    `compare_designs (${output.question}): flat and normalized results ` +
      `${output.match ? "match" : `differ in ${output.differenceCount} row${output.differenceCount === 1 ? "" : "s"}`} ` +
      `(flat ${output.flatRowCount} rows, normalized ${output.normalizedRowCount} rows).`,
  );
  if (output.differences.length > 0) {
    lines.push("Differences:");
    for (const difference of output.differences.slice(0, 5)) {
      const fields = difference.changedFields
        .map((field) => {
          const flatValue = difference.flat ? escapeCell(difference.flat[field]) : "missing row";
          const normalizedValue = difference.normalized
            ? escapeCell(difference.normalized[field])
            : "missing row";
          return `${field}: flat ${flatValue} vs normalized ${normalizedValue}`;
        })
        .join("; ");
      lines.push(`- ${difference.key}: ${fields}`);
    }
    if (output.differenceCount > 5) {
      lines.push(
        `- ...and ${output.differenceCount - 5} more differing row(s) in structuredContent.`,
      );
    }
  }
  lines.push(anomaliesText(output.anomalies));
  return lines.join("\n");
}

function compareRows(
  question: SalesQuestion,
  flatRows: SalesRow[],
  normalizedRows: SalesRow[],
): { match: boolean; differenceCount: number; differences: CompareDesignsOutput["differences"] } {
  const definition = SALES_QUESTION_DEFINITIONS[question];
  const keyFor = (row: SalesRow): string =>
    definition.keyColumns.length === 0
      ? "summary"
      : definition.keyColumns.map((column) => escapeCell(row[column])).join(" | ");
  const flatByKey = new Map(flatRows.map((row) => [keyFor(row), row]));
  const normalizedByKey = new Map(normalizedRows.map((row) => [keyFor(row), row]));
  const keys = [...new Set([...flatByKey.keys(), ...normalizedByKey.keys()])].sort((a, b) =>
    a.localeCompare(b),
  );
  const allDifferences: CompareDesignsOutput["differences"] = [];
  for (const key of keys) {
    const flat = flatByKey.get(key) ?? null;
    const normalized = normalizedByKey.get(key) ?? null;
    const changedFields =
      !flat || !normalized
        ? [...definition.columns]
        : definition.columns.filter((column) => !Object.is(flat[column], normalized[column]));
    if (changedFields.length > 0) {
      allDifferences.push({ key, flat, normalized, changedFields });
    }
  }
  return {
    match: allDifferences.length === 0,
    differenceCount: allDifferences.length,
    differences: allDifferences.slice(0, MAX_DIFFERENCES),
  };
}

/** Registers the three read-only Neon sales tools. */
export function registerSalesTools(server: McpServer): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe sales schema",
      description:
        "Explain how the sales database is designed: list the six sales tables (public.customers, public.categories, public.products, public.orders, public.order_items and staging.flat_sales) with their columns, data types, nullability, identity columns, primary keys, unique keys and foreign-key links. Use this when the user asks how the sales data is structured or normalized. It returns schema metadata only, never rows, indexes or check constraints.",
      inputSchema: z.strictObject({}),
      outputSchema: describeSchemaOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_, ctx) => {
      const access = salesAccess(ctx.http?.authInfo);
      if (access.kind === "error") return access.result;
      try {
        const raw = await withReadOnlyDatabase(env.DATABASE_URL, async (client) => {
          const columns = await client.query<SchemaColumnRow>(SCHEMA_COLUMNS_SQL);
          const constraints = await client.query<SchemaConstraintRow>(SCHEMA_CONSTRAINTS_SQL);
          const foreignKeys = await client.query<SchemaForeignKeyRow>(SCHEMA_FOREIGN_KEYS_SQL);
          return {
            columns: columns.rows,
            constraints: constraints.rows,
            foreignKeys: foreignKeys.rows,
          };
        });
        const output = buildSchemaTables(raw.columns, raw.constraints, raw.foreignKeys);
        return {
          content: [{ type: "text", text: describeSchemaText(output) }],
          structuredContent: output,
        };
      } catch (error) {
        return databaseToolError(
          "describe_schema",
          "describe_schema",
          error,
          "The sales schema could not be described right now. Please try again.",
        );
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales business question",
      description: [
        "Answer one named sales question for the signed-in user's company from the normalized Neon tables in a read-only snapshot. Results are capped and returned as structured rows.",
        "Questions: monthly_revenue (monthly orders, units, revenue and average order value); monthly_growth (monthly revenue compared with the previous month and percentage change); top_products (top 10 products by revenue); top_categories (top 10 categories by revenue); best_customers (top 10 customers overall); top_customers_by_month (top 3 customers per month; use this for questions like who bought the most last month); sales_by_city (orders, units and revenue by the customer's current city); largest_orders (top 10 orders); repeat_customer_rate (customer count, repeat customers, repeat rate and repeat revenue share); sales_by_weekday (Monday first).",
        "Use this tool when the user asks for sales numbers or a named business question. Use describe_schema to explain the table design and compare_designs to compare the flat and normalized designs. This tool never accepts SQL.",
      ].join(" "),
      inputSchema: z.strictObject({ question: salesQuestionSchema }),
      outputSchema: answerOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, ctx) => {
      const access = salesAccess(ctx.http?.authInfo);
      if (access.kind === "error") return access.result;
      const definition = SALES_QUESTION_DEFINITIONS[args.question];
      try {
        const rawRows = await withReadOnlyDatabase(env.DATABASE_URL, async (client) => {
          const result = await client.query(definition.normalizedSql, [access.orgId]);
          return result.rows;
        });
        const rows = validateQuestionRows(args.question, rawRows);
        const output = answerOutputSchema.parse({
          question: args.question,
          columns: [...definition.columns],
          rows,
          rowCount: rows.length,
        });
        return {
          content: [{ type: "text", text: answerText(output) }],
          structuredContent: output,
        };
      } catch (error) {
        return databaseToolError(
          "answer_business_question",
          args.question,
          error,
          "The sales question could not be answered right now. Please try again.",
        );
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare flat and normalized sales designs",
      description:
        "Compare how the draft flat spreadsheet (staging.flat_sales) and the normalized sales tables answer one of the same ten named questions from answer_business_question, all within one consistent read-only snapshot. Use this when the user asks whether the designs disagree or why normalization matters. It always reports the row-level differences plus three fixed anomaly checks: flat product names missing from the normalized product catalog (the check that reveals combined cells such as 'Desk Organizer, Pen Cup'; it reports the unmatched value and does not parse cells), customers whose flat-file cities disagree with their normalized current city (up to 50 customers ordered by affected orders, up to 10 cities each with flatCityCount and cityDriftTotal), and totals reconciliation for lines, orders, units and revenue. This tool never accepts SQL.",
      inputSchema: z.strictObject({ question: salesQuestionSchema }),
      outputSchema: compareDesignsOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, ctx) => {
      const access = salesAccess(ctx.http?.authInfo);
      if (access.kind === "error") return access.result;
      const definition = SALES_QUESTION_DEFINITIONS[args.question];
      try {
        const raw = await withReadOnlyDatabase(env.DATABASE_URL, async (client) => {
          const flat = await client.query(definition.flatSql, [access.orgId]);
          const normalized = await client.query(definition.normalizedSql, [access.orgId]);
          const unmatched = await client.query(UNMATCHED_FLAT_PRODUCTS_SQL, [access.orgId]);
          const drift = await client.query(CITY_DRIFT_SQL, [access.orgId]);
          const totals = await client.query(TOTALS_SQL, [access.orgId]);
          return {
            flat: flat.rows,
            normalized: normalized.rows,
            unmatched: unmatched.rows,
            drift: drift.rows,
            totals: totals.rows,
          };
        });

        const flatRows = validateQuestionRows(args.question, raw.flat);
        const normalizedRows = validateQuestionRows(args.question, raw.normalized);
        const comparison = compareRows(args.question, flatRows, normalizedRows);

        const unmatchedRows = z.array(unmatchedFlatProductSqlRowSchema).parse(raw.unmatched);
        const unmatchedFlatProductsTotal = unmatchedRows[0]?.totalCount ?? 0;
        if (
          unmatchedRows.length > MAX_UNMATCHED_FLAT_PRODUCTS ||
          unmatchedFlatProductsTotal < unmatchedRows.length ||
          unmatchedRows.some((row) => row.totalCount !== unmatchedFlatProductsTotal)
        ) {
          throw new Error("The unmatched flat products query returned an inconsistent cap.");
        }
        const unmatchedFlatProducts = unmatchedRows.map((row) => ({
          productName: row.productName,
          orders: row.orders,
          units: row.units,
          revenue: row.revenue,
        }));

        const driftRows = z.array(cityDriftSqlRowSchema).parse(raw.drift);
        const cityDriftTotal = driftRows[0]?.totalCount ?? 0;
        if (
          driftRows.length > MAX_CITY_DRIFT_CUSTOMERS ||
          cityDriftTotal < driftRows.length ||
          driftRows.some((row) => row.totalCount !== cityDriftTotal)
        ) {
          throw new Error("The city drift query returned an inconsistent cap.");
        }
        for (const row of driftRows) {
          if (
            row.flatCityCount < 2 ||
            row.flatCities.length > row.flatCityCount ||
            row.flatCities.length > MAX_FLAT_CITIES_PER_DRIFT_CUSTOMER
          ) {
            throw new Error("The city drift query returned an inconsistent city count.");
          }
        }
        const cityDrift = driftRows.map((row) => ({
          customerName: row.customerName,
          customerEmail: row.customerEmail,
          currentCity: row.currentCity,
          flatCityCount: row.flatCityCount,
          flatCities: row.flatCities,
        }));

        const firstTotals = raw.totals[0];
        if (!firstTotals) {
          throw new Error("The totals reconciliation query returned no row.");
        }
        const parsedTotals = totalsRowSchema.parse(firstTotals);
        const totals = {
          ...parsedTotals,
          reconciles:
            parsedTotals.flatOrders === parsedTotals.normalizedOrders &&
            parsedTotals.flatUnits === parsedTotals.normalizedUnits &&
            parsedTotals.flatRevenue === parsedTotals.normalizedRevenue,
        };

        const output = compareDesignsOutputSchema.parse({
          question: args.question,
          match: comparison.match,
          differenceCount: comparison.differenceCount,
          flatRowCount: flatRows.length,
          normalizedRowCount: normalizedRows.length,
          differences: comparison.differences,
          anomalies: {
            unmatchedFlatProducts,
            unmatchedFlatProductsTotal,
            cityDrift,
            cityDriftTotal,
            totals,
          },
        });
        return {
          content: [{ type: "text", text: compareDesignsText(output) }],
          structuredContent: output,
        };
      } catch (error) {
        return databaseToolError(
          "compare_designs",
          args.question,
          error,
          "The design comparison could not be completed right now. Please try again.",
        );
      }
    },
  );
}
