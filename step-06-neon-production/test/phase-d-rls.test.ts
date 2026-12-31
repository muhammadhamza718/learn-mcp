import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { describe, expect, inject, it, vi } from "vitest";
import { forTenant } from "../src/db";
import {
  CREATE_ORDER_CUSTOMER_SQL,
  CREATE_ORDER_PRODUCTS_SQL,
  CREATE_ORDER_STORED_ITEMS_SQL,
  CREATE_ORDER_TOTALS_SQL,
} from "../src/sales-create";
import { buildListOrdersQuery } from "../src/sales-list";
import { SALES_QUESTION_DEFINITIONS } from "../src/sales-questions";
import {
  bestCustomersSql,
  monthlyRevenueSql,
  salesTotalsSql,
  topProductsSql,
} from "../src/sales-shared";
import {
  CITY_DRIFT_SQL,
  TOTALS_SQL,
  UNMATCHED_FLAT_PRODUCTS_SQL,
} from "../src/sales-tools";
import { databaseToolError } from "../src/tool-result";
import { createTestAccessToken } from "./helpers/auth";
import { callTool, textOf } from "./helpers/mcp";
import { cleanupCompanyRows, withDirectClient } from "./helpers/sales-fixtures";

const directDatabaseUrl = inject("testDirectDatabaseUrl");
const rowLevelSecurityMigrationSql = inject("rowLevelSecurityMigrationSql");

const BUSINESS_TABLES = [
  { schema: "public", table: "categories" },
  { schema: "public", table: "customers" },
  { schema: "public", table: "order_items" },
  { schema: "public", table: "orders" },
  { schema: "public", table: "products" },
  { schema: "staging", table: "flat_sales" },
] as const;

const BUSINESS_TABLE_FILTER = BUSINESS_TABLES.map(
  ({ schema, table }) => `('${schema}', '${table}')`,
).join(", ");

const EXPECTED_POLICY =
  "(org_id = current_setting('app.tenant_id'::text, true))";

function withDirect(run: (client: Client) => Promise<void>): Promise<void> {
  return withDirectClient(directDatabaseUrl, run);
}

interface FixtureCompany {
  orgId: string;
  customerName: string;
  customerEmail: string;
  customerCity: string;
  categoryName: string;
  productName: string;
  orderId: string;
  orderDate: string;
  quantity: number;
  unitPrice: string;
}

interface FixtureIds {
  categoryId: string;
  customerId: string;
  productId: string;
}

async function insertCompanyFixture(
  client: Client,
  fixture: FixtureCompany,
): Promise<FixtureIds> {
  const category = await client.query<{ id: string }>(
    `INSERT INTO public.categories (org_id, category_name)
     VALUES ($1, $2)
     RETURNING category_id::text AS id`,
    [fixture.orgId, fixture.categoryName],
  );
  const categoryId = category.rows[0]?.id;
  if (!categoryId) throw new Error("Fixture category insert returned no id.");

  const customer = await client.query<{ id: string }>(
    `INSERT INTO public.customers (org_id, customer_name, customer_email, customer_city)
     VALUES ($1, $2, $3, $4)
     RETURNING customer_id::text AS id`,
    [fixture.orgId, fixture.customerName, fixture.customerEmail, fixture.customerCity],
  );
  const customerId = customer.rows[0]?.id;
  if (!customerId) throw new Error("Fixture customer insert returned no id.");

  const product = await client.query<{ id: string }>(
    `INSERT INTO public.products (org_id, product_name, category_id, unit_price)
     VALUES ($1, $2, $3, $4::numeric)
     RETURNING product_id::text AS id`,
    [fixture.orgId, fixture.productName, categoryId, fixture.unitPrice],
  );
  const productId = product.rows[0]?.id;
  if (!productId) throw new Error("Fixture product insert returned no id.");

  await client.query(
    `INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
     VALUES ($1, $2, $3::date, $4)`,
    [fixture.orgId, fixture.orderId, fixture.orderDate, customerId],
  );
  await client.query(
    `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
     VALUES ($1, $2, $3, $4, $5::numeric)`,
    [fixture.orgId, fixture.orderId, productId, fixture.quantity, fixture.unitPrice],
  );
  await client.query(
    `INSERT INTO staging.flat_sales
       (org_id, order_id, order_date, customer_name, customer_email, customer_city,
        product_name, product_category, unit_price, quantity)
     VALUES ($1, $2, $3::date, $4, $5, $6, $7, $8, $9::numeric, $10)`,
    [
      fixture.orgId,
      fixture.orderId,
      fixture.orderDate,
      fixture.customerName,
      fixture.customerEmail,
      fixture.customerCity,
      fixture.productName,
      fixture.categoryName,
      fixture.unitPrice,
      fixture.quantity,
    ],
  );
  return { categoryId, customerId, productId };
}

function companyA(suffix: string, orgId: string): FixtureCompany {
  return {
    orgId,
    customerName: `Alice Alpha ${suffix}`,
    customerEmail: `alice.${suffix}@example.test`,
    customerCity: `Austin ${suffix}`,
    categoryName: `Alpha Widgets ${suffix}`,
    productName: `Alpha Widget ${suffix}`,
    orderId: `SO-ALPHA-${suffix}`,
    orderDate: "2026-03-15",
    quantity: 2,
    unitPrice: "10.00",
  };
}

function companyB(suffix: string, orgId: string): FixtureCompany {
  return {
    orgId,
    customerName: `Bob Beta ${suffix}`,
    customerEmail: `bob.${suffix}@example.test`,
    customerCity: `Boston ${suffix}`,
    categoryName: `Beta Gadgets ${suffix}`,
    productName: `Beta Gadget ${suffix}`,
    orderId: `SO-BETA-${suffix}`,
    orderDate: "2026-04-16",
    quantity: 3,
    unitPrice: "100.00",
  };
}

function markers(fixture: FixtureCompany): string[] {
  return [
    fixture.customerName,
    fixture.customerEmail,
    fixture.customerCity,
    fixture.categoryName,
    fixture.productName,
    fixture.orderId,
  ];
}

async function queryTableMatrix(
  client: Client,
): Promise<Array<{ table_name: string; org_id: string; rows: number }>> {
  const result = await client.query<{ table_name: string; org_id: string; rows: number }>(`
    SELECT 'public.categories' AS table_name, org_id, count(*)::int AS rows
      FROM public.categories GROUP BY org_id
    UNION ALL
    SELECT 'public.customers', org_id, count(*)::int FROM public.customers GROUP BY org_id
    UNION ALL
    SELECT 'public.order_items', org_id, count(*)::int FROM public.order_items GROUP BY org_id
    UNION ALL
    SELECT 'public.orders', org_id, count(*)::int FROM public.orders GROUP BY org_id
    UNION ALL
    SELECT 'public.products', org_id, count(*)::int FROM public.products GROUP BY org_id
    UNION ALL
    SELECT 'staging.flat_sales', org_id, count(*)::int FROM staging.flat_sales GROUP BY org_id
    ORDER BY 1, 2`);
  return result.rows;
}

describe("Phase D row-level security", () => {
  it("enables and forces RLS with identical all-role policies and no reachable bypass objects", async () => {
    await withDirect(async (client) => {
      const relations = await client.query<{
        schema_name: string;
        table_name: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(`
        SELECT n.nspname AS schema_name,
               c.relname AS table_name,
               c.relrowsecurity,
               c.relforcerowsecurity
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname IN ('public', 'staging')
           AND c.relkind IN ('r', 'p')
           AND NOT (n.nspname = 'public' AND c.relname = 'schema_migrations')
         ORDER BY 1, 2`);
      expect(relations.rows).toEqual(
        BUSINESS_TABLES.map(({ schema, table }) => ({
          schema_name: schema,
          table_name: table,
          relrowsecurity: true,
          relforcerowsecurity: true,
        })),
      );

      const policies = await client.query<{
        schemaname: string;
        tablename: string;
        policyname: string;
        permissive: string;
        roles: string;
        cmd: string;
        qual: string | null;
        with_check: string | null;
      }>(`
        SELECT schemaname,
               tablename,
               policyname,
               permissive,
               roles::text AS roles,
               cmd,
               qual,
               with_check
          FROM pg_catalog.pg_policies
         WHERE (schemaname, tablename) IN (${BUSINESS_TABLE_FILTER})
         ORDER BY 1, 2, 3`);
      expect(policies.rows).toHaveLength(BUSINESS_TABLES.length);
      for (const policy of policies.rows) {
        expect(policy.policyname).toBe("org_id_policy");
        expect(policy.permissive).toBe("PERMISSIVE");
        expect(policy.cmd).toBe("ALL");
        expect(policy.roles).toBe("{public}");
        expect(policy.qual).toBe(EXPECTED_POLICY);
        expect(policy.with_check).toBe(EXPECTED_POLICY);
      }

      const truncate = await client.query<{
        table_name: string;
        owner_truncate: boolean;
        connector_truncate: boolean;
        public_truncate: boolean;
      }>(`
        SELECT n.nspname || '.' || c.relname AS table_name,
               has_table_privilege(current_user, c.oid, 'TRUNCATE') AS owner_truncate,
               has_table_privilege('mcp_connector', c.oid, 'TRUNCATE') AS connector_truncate,
               has_table_privilege('public', c.oid, 'TRUNCATE') AS public_truncate
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE (n.nspname, c.relname) IN (${BUSINESS_TABLE_FILTER})
         ORDER BY 1`);
      expect(truncate.rows).toEqual(
        BUSINESS_TABLES.map(({ schema, table }) => ({
          table_name: `${schema}.${table}`,
          owner_truncate: false,
          connector_truncate: false,
          public_truncate: false,
        })),
      );

      const reachableSecurityDefiner = await client.query<{ object_name: string }>(`
        SELECT n.nspname || '.' || p.proname || '(' ||
               pg_get_function_identity_arguments(p.oid) || ')' AS object_name
          FROM pg_catalog.pg_proc p
          JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname IN ('public', 'staging')
           AND p.prosecdef
           AND has_function_privilege('mcp_connector', p.oid, 'EXECUTE')`);
      expect(reachableSecurityDefiner.rows).toEqual([]);

      const reachableViews = await client.query<{ object_name: string }>(`
        SELECT n.nspname || '.' || c.relname AS object_name
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname IN ('public', 'staging')
           AND c.relkind = 'v'
           AND has_table_privilege('mcp_connector', c.oid, 'SELECT')
           AND NOT EXISTS (
             SELECT 1
               FROM unnest(coalesce(c.reloptions, ARRAY[]::text[])) AS option
              WHERE option ~* '^security_invoker=(true|on|1)$'
           )`);
      expect(reachableViews.rows).toEqual([]);

      const reachableMaterializedViews = await client.query<{ object_name: string }>(`
        SELECT n.nspname || '.' || c.relname AS object_name
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname IN ('public', 'staging')
           AND c.relkind = 'm'
           AND has_table_privilege('mcp_connector', c.oid, 'SELECT')`);
      expect(reachableMaterializedViews.rows).toEqual([]);
    });
  }, 60_000);

  it("hardening: migration is idempotent and closes SECURITY DEFINER, unsafe view, materialized view and default grants", async () => {
    await withDirect(async (client) => {
      await client.query("BEGIN");
      try {
        await client.query(
          `CREATE FUNCTION public.tmp_rls_secdef() RETURNS integer
             LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'`,
        );
        await client.query(
          "GRANT EXECUTE ON FUNCTION public.tmp_rls_secdef() TO mcp_connector, PUBLIC",
        );
        await client.query("CREATE VIEW public.tmp_rls_view AS SELECT * FROM public.orders");
        await client.query("GRANT SELECT ON public.tmp_rls_view TO mcp_connector, PUBLIC");
        await client.query(
          "CREATE MATERIALIZED VIEW public.tmp_rls_matview AS SELECT * FROM public.orders WITH NO DATA",
        );
        await client.query(
          "GRANT SELECT ON public.tmp_rls_matview TO mcp_connector, PUBLIC",
        );

        const before = await client.query<{
          fn_reachable: boolean;
          view_reachable: boolean;
          matview_reachable: boolean;
        }>(`
          SELECT has_function_privilege('mcp_connector', 'public.tmp_rls_secdef()', 'EXECUTE') AS fn_reachable,
                 has_table_privilege('mcp_connector', 'public.tmp_rls_view', 'SELECT') AS view_reachable,
                 has_table_privilege('mcp_connector', 'public.tmp_rls_matview', 'SELECT') AS matview_reachable`);
        expect(before.rows[0]).toEqual({
          fn_reachable: true,
          view_reachable: true,
          matview_reachable: true,
        });

        await client.query(rowLevelSecurityMigrationSql);
        await client.query(rowLevelSecurityMigrationSql);

        const after = await client.query<{
          fn_reachable: boolean;
          view_reachable: boolean;
          matview_reachable: boolean;
        }>(`
          SELECT has_function_privilege('mcp_connector', 'public.tmp_rls_secdef()', 'EXECUTE') AS fn_reachable,
                 has_table_privilege('mcp_connector', 'public.tmp_rls_view', 'SELECT') AS view_reachable,
                 has_table_privilege('mcp_connector', 'public.tmp_rls_matview', 'SELECT') AS matview_reachable`);
        expect(after.rows[0]).toEqual({
          fn_reachable: false,
          view_reachable: false,
          matview_reachable: false,
        });

        await client.query(
          `CREATE FUNCTION public.tmp_rls_new_fn() RETURNS integer
             LANGUAGE sql AS 'SELECT 1'`,
        );
        const newFn = await client.query<{ reachable: boolean }>(`
          SELECT has_function_privilege('mcp_connector', 'public.tmp_rls_new_fn()', 'EXECUTE') AS reachable`);
        expect(newFn.rows[0]?.reachable).toBe(false);
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
      }
    });
  }, 60_000);

  it("keeps row values out of tool errors and logs", () => {
    const rowMarker = "Bob Beta secret@example.test 100.00";
    const sqlMarker = "SELECT customer_email FROM public.customers";
    const logged: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
    try {
      const error = Object.assign(new Error(`${rowMarker} in ${sqlMarker}`), {
        code: "42501",
      });
      const result = databaseToolError(
        "list_orders",
        "list_orders",
        error,
        "The orders could not be listed right now. Please try again.",
      );
      const text = result.content.map((content) => content.text).join("\n");
      expect(text).toMatch(/Reference ID: [0-9a-f-]{36}\.$/u);
      expect(text).not.toContain(rowMarker);
      expect(text).not.toContain("42501");
      expect(text).not.toContain(sqlMarker);
      expect(logged).toHaveLength(1);
      const parsed = JSON.parse(logged[0] ?? "{}") as Record<string, unknown>;
      expect(parsed).toEqual({
        event: "sales_tool_error",
        tool: "list_orders",
        operation: "list_orders",
        referenceId: expect.stringMatching(/^[0-9a-f-]{36}$/u),
        errorName: "Error",
        sqlState: "42501",
      });
      expect(logged[0]).not.toContain(rowMarker);
      expect(logged[0]).not.toContain(sqlMarker);
    } finally {
      spy.mockRestore();
    }
  });

  it("data matrix: company A sees only its rows in every table and tool, and cannot write company B rows", async () => {
    const suffix = crypto.randomUUID().slice(0, 8);
    const tokenA = await createTestAccessToken();
    const tokenB = await createTestAccessToken();
    const fixtureA = companyA(suffix, tokenA.orgId);
    const fixtureB = companyB(suffix, tokenB.orgId);
    const markersB = markers(fixtureB);
    const extraOrderB = `SO-BETA2-${suffix}`;
    const errorLogs: string[] = [];
    const consoleSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errorLogs.push(args.map(String).join(" "));
    });

    try {
      expect(tokenA.orgId).not.toBe(tokenB.orgId);

      const { idsA, idsB } = await withDirectClient(directDatabaseUrl, async (client) => {
        const insertedA = await insertCompanyFixture(client, fixtureA);
        const insertedB = await insertCompanyFixture(client, fixtureB);
        // A second B order lets the matrix test a cross-tenant order_items
        // insert without hitting a duplicate primary key or a foreign key.
        await client.query(
          `INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
           VALUES ($1, $2, DATE '2026-04-17', $3)`,
          [fixtureB.orgId, extraOrderB, insertedB.customerId],
        );
        return { idsA: insertedA, idsB: insertedB };
      });

      // Table matrix as company A and company B: each query has no org_id
      // filter, so only row-level security can hide the other company's rows.
      const tableRowsA = await forTenant(
        fixtureA.orgId,
        env.HYPERDRIVE.connectionString,
        queryTableMatrix,
        { readOnly: true },
      );
      expect(tableRowsA.map((row) => row.table_name).sort()).toEqual(
        BUSINESS_TABLES.map(({ schema, table }) => `${schema}.${table}`).sort(),
      );
      expect(tableRowsA.every((row) => row.org_id === fixtureA.orgId && row.rows > 0)).toBe(true);

      const tableRowsB = await forTenant(
        fixtureB.orgId,
        env.HYPERDRIVE.connectionString,
        queryTableMatrix,
        { readOnly: true },
      );
      expect(tableRowsB.map((row) => row.table_name).sort()).toEqual(
        BUSINESS_TABLES.map(({ schema, table }) => `${schema}.${table}`).sort(),
      );
      expect(tableRowsB.every((row) => row.org_id === fixtureB.orgId && row.rows > 0)).toBe(true);

      // A fresh connector connection with no tenant set sees nothing.
      await withDirectClient(env.HYPERDRIVE.connectionString, async (client) => {
        const identity = await client.query<{ role: string }>(
          "SELECT current_user AS role",
        );
        expect(identity.rows[0]?.role).toBe("mcp_connector");
        const counts = await client.query<Record<(typeof BUSINESS_TABLES)[number]["table"], number>>(`
          SELECT (SELECT count(*)::int FROM public.customers) AS customers,
                 (SELECT count(*)::int FROM public.categories) AS categories,
                 (SELECT count(*)::int FROM public.products) AS products,
                 (SELECT count(*)::int FROM public.orders) AS orders,
                 (SELECT count(*)::int FROM public.order_items) AS order_items,
                 (SELECT count(*)::int FROM staging.flat_sales) AS flat_sales`);
        expect(counts.rows[0]).toEqual({
          customers: 0,
          categories: 0,
          products: 0,
          orders: 0,
          order_items: 0,
          flat_sales: 0,
        });
      });

      // Cross-tenant writes as company A must be refused by the policy's WITH
      // CHECK predicate on every public table the connector can write, and
      // updates/deletes aimed at company B must touch zero rows.
      await forTenant(
        fixtureA.orgId,
        env.HYPERDRIVE.connectionString,
        async (client) => {
          const attemptDenied = async (
            sql: string,
            params: unknown[],
          ): Promise<string | undefined> => {
            await client.query("SAVEPOINT denied_probe");
            let code: string | undefined;
            try {
              await client.query(sql, params);
            } catch (error) {
              code = (error as { code?: string }).code;
            }
            await client.query("ROLLBACK TO SAVEPOINT denied_probe");
            return code;
          };
          const affectedRows = async (
            sql: string,
            params: unknown[],
          ): Promise<number> => {
            await client.query("SAVEPOINT scoped_probe");
            try {
              const result = await client.query(sql, params);
              return result.rowCount ?? 0;
            } finally {
              await client.query("ROLLBACK TO SAVEPOINT scoped_probe");
            }
          };

          expect(
            await attemptDenied(
              "INSERT INTO public.categories (org_id, category_name) VALUES ($1, $2)",
              [fixtureB.orgId, `Cross Category ${suffix}`],
            ),
            "cross-tenant categories insert",
          ).toBe("42501");
          expect(
            await attemptDenied(
              `INSERT INTO public.customers (org_id, customer_name, customer_email, customer_city)
               VALUES ($1, $2, $3, $4)`,
              [
                fixtureB.orgId,
                `Cross Customer ${suffix}`,
                `cross.${suffix}@example.test`,
                `Cross City ${suffix}`,
              ],
            ),
            "cross-tenant customers insert",
          ).toBe("42501");
          expect(
            await attemptDenied(
              `INSERT INTO public.products (org_id, product_name, category_id, unit_price)
               VALUES ($1, $2, $3, 5.00)`,
              [fixtureB.orgId, `Cross Product ${suffix}`, idsB.categoryId],
            ),
            "cross-tenant products insert",
          ).toBe("42501");
          expect(
            await attemptDenied(
              `INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
               VALUES ($1, $2, DATE '2026-05-01', $3)`,
              [fixtureB.orgId, `SO-CROSS-${suffix}`, idsB.customerId],
            ),
            "cross-tenant orders insert",
          ).toBe("42501");
          expect(
            await attemptDenied(
              `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
               VALUES ($1, $2, $3, 1, 100.00)`,
              [fixtureB.orgId, extraOrderB, idsB.productId],
            ),
            "cross-tenant order_items insert",
          ).toBe("42501");

          // Changing a visible company A row to company B must fail WITH CHECK.
          expect(
            await attemptDenied(
              "UPDATE public.categories SET org_id = $1 WHERE org_id = $2 AND category_id = $3",
              [fixtureB.orgId, fixtureA.orgId, idsA.categoryId],
            ),
            "cross-tenant categories update",
          ).toBe("42501");

          expect(
            await affectedRows(
              "UPDATE public.categories SET category_name = category_name WHERE org_id = $1",
              [fixtureB.orgId],
            ),
            "visible categories update",
          ).toBe(0);
          expect(
            await affectedRows(
              "UPDATE public.customers SET customer_city = customer_city WHERE org_id = $1",
              [fixtureB.orgId],
            ),
            "visible customers update",
          ).toBe(0);
          expect(
            await affectedRows(
              "UPDATE public.products SET unit_price = unit_price WHERE org_id = $1",
              [fixtureB.orgId],
            ),
            "visible products update",
          ).toBe(0);
          expect(
            await affectedRows(
              "UPDATE public.orders SET order_date = order_date WHERE org_id = $1",
              [fixtureB.orgId],
            ),
            "visible orders update",
          ).toBe(0);
          expect(
            await affectedRows(
              "UPDATE public.order_items SET quantity = quantity WHERE org_id = $1",
              [fixtureB.orgId],
            ),
            "visible order_items update",
          ).toBe(0);

          expect(
            await affectedRows(
              "DELETE FROM public.order_items WHERE org_id = $1",
              [fixtureB.orgId],
            ),
            "visible order_items delete",
          ).toBe(0);
          expect(
            await affectedRows("DELETE FROM public.orders WHERE org_id = $1", [fixtureB.orgId]),
            "visible orders delete",
          ).toBe(0);
          expect(
            await affectedRows("DELETE FROM public.products WHERE org_id = $1", [fixtureB.orgId]),
            "visible products delete",
          ).toBe(0);
          expect(
            await affectedRows("DELETE FROM public.customers WHERE org_id = $1", [fixtureB.orgId]),
            "visible customers delete",
          ).toBe(0);
          expect(
            await affectedRows("DELETE FROM public.categories WHERE org_id = $1", [fixtureB.orgId]),
            "visible categories delete",
          ).toBe(0);
        },
      );

      // Tool matrix as company A: every tool must return only A's data.
      const schemaResult = await callTool(tokenA.accessToken, 1, "describe_schema", {});
      expect(schemaResult.isError, textOf(schemaResult)).toBeUndefined();
      const schemaTables = (
        schemaResult.structuredContent as { tables: Array<{ table: string }> }
      ).tables.map((table) => table.table);
      expect(schemaTables.sort()).toEqual(
        BUSINESS_TABLES.map(({ schema, table }) => `${schema}.${table}`).sort(),
      );
      const schemaText = `${textOf(schemaResult)}\n${JSON.stringify(schemaResult.structuredContent)}`;
      for (const marker of markersB) expect(schemaText).not.toContain(marker);

      const answerResult = await callTool(tokenA.accessToken, 2, "answer_business_question", {
        question: "top_products",
      });
      expect(answerResult.isError, textOf(answerResult)).toBeUndefined();
      expect(answerResult.structuredContent).toEqual({
        question: "top_products",
        columns: ["productName", "units", "revenue"],
        rows: [{ productName: fixtureA.productName, units: 2, revenue: "20.00" }],
        rowCount: 1,
      });
      const answerText = `${textOf(answerResult)}\n${JSON.stringify(answerResult.structuredContent)}`;
      for (const marker of markersB) expect(answerText).not.toContain(marker);

      const compareResult = await callTool(tokenA.accessToken, 3, "compare_designs", {
        question: "top_products",
      });
      expect(compareResult.isError, textOf(compareResult)).toBeUndefined();
      expect(compareResult.structuredContent).toEqual({
        question: "top_products",
        match: true,
        differenceCount: 0,
        flatRowCount: 1,
        normalizedRowCount: 1,
        differences: [],
        anomalies: {
          unmatchedFlatProducts: [],
          unmatchedFlatProductsTotal: 0,
          cityDrift: [],
          cityDriftTotal: 0,
          totals: {
            flatLines: 1,
            normalizedLines: 1,
            flatOrders: 1,
            normalizedOrders: 1,
            flatUnits: 2,
            normalizedUnits: 2,
            flatRevenue: "20.00",
            normalizedRevenue: "20.00",
            reconciles: true,
          },
        },
      });
      const compareText = `${textOf(compareResult)}\n${JSON.stringify(compareResult.structuredContent)}`;
      for (const marker of markersB) expect(compareText).not.toContain(marker);

      const listResult = await callTool(tokenA.accessToken, 4, "list_orders", {});
      expect(listResult.isError, textOf(listResult)).toBeUndefined();
      expect(listResult.structuredContent).toEqual({
        orders: [
          {
            orderId: fixtureA.orderId,
            orderDate: fixtureA.orderDate,
            customerName: fixtureA.customerName,
            customerEmail: fixtureA.customerEmail,
            units: 2,
            revenue: "20.00",
            lineCount: 1,
          },
        ],
        rowCount: 1,
        hasMore: false,
        nextCursor: null,
      });
      const listText = `${textOf(listResult)}\n${JSON.stringify(listResult.structuredContent)}`;
      for (const marker of markersB) expect(listText).not.toContain(marker);

      const summaryResult = await callTool(tokenA.accessToken, 5, "get_sales_summary", {
        groupBy: "customer",
      });
      expect(summaryResult.isError, textOf(summaryResult)).toBeUndefined();
      expect(summaryResult.structuredContent).toEqual({
        groupBy: "customer",
        rows: [
          {
            customerName: fixtureA.customerName,
            customerEmail: fixtureA.customerEmail,
            orders: 1,
            units: 2,
            revenue: "20.00",
          },
        ],
        rowCount: 1,
        hasMore: false,
        totals: { orders: 1, units: 2, revenue: "20.00" },
      });
      const summaryText = `${textOf(summaryResult)}\n${JSON.stringify(summaryResult.structuredContent)}`;
      for (const marker of markersB) expect(summaryText).not.toContain(marker);

      const createdA = await callTool(tokenA.accessToken, 6, "create_order", {
        orderId: `SO-RLS-NEW-${suffix}`,
        orderDate: "2026-05-02",
        customerEmail: fixtureA.customerEmail,
        items: [{ productName: fixtureA.productName, quantity: 1 }],
      });
      expect(createdA.isError, textOf(createdA)).toBeUndefined();
      expect(createdA.structuredContent).toEqual({
        orderId: `SO-RLS-NEW-${suffix}`,
        orderDate: "2026-05-02",
        customerName: fixtureA.customerName,
        customerEmail: fixtureA.customerEmail,
        items: [
          {
            productName: fixtureA.productName,
            quantity: 1,
            unitPrice: "10.00",
            lineTotal: "10.00",
          },
        ],
        totalUnits: 1,
        totalAmount: "10.00",
      });
      const createdText = `${textOf(createdA)}\n${JSON.stringify(createdA.structuredContent)}`;
      for (const marker of markersB) expect(createdText).not.toContain(marker);

      // Missing vs other-company records must look identical to company A.
      const otherEmail = await callTool(tokenA.accessToken, 7, "create_order", {
        orderId: `SO-EMAIL-B-${suffix}`,
        orderDate: "2026-05-03",
        customerEmail: fixtureB.customerEmail,
        items: [{ productName: fixtureA.productName, quantity: 1 }],
      });
      const missingEmailValue = `missing.${suffix}@example.test`;
      const missingEmail = await callTool(tokenA.accessToken, 8, "create_order", {
        orderId: `SO-EMAIL-N-${suffix}`,
        orderDate: "2026-05-03",
        customerEmail: missingEmailValue,
        items: [{ productName: fixtureA.productName, quantity: 1 }],
      });
      expect(otherEmail.isError).toBe(true);
      expect(missingEmail.isError).toBe(true);
      expect(otherEmail.structuredContent).toBeUndefined();
      expect(missingEmail.structuredContent).toBeUndefined();
      expect(textOf(otherEmail)).toContain(fixtureB.customerEmail);
      expect(textOf(otherEmail).replaceAll(fixtureB.customerEmail, "<email>")).toBe(
        textOf(missingEmail).replaceAll(missingEmailValue, "<email>"),
      );
      expect(textOf(otherEmail)).not.toContain(fixtureB.customerName);
      expect(textOf(otherEmail)).not.toContain(fixtureA.customerName);

      const otherProduct = await callTool(tokenA.accessToken, 9, "create_order", {
        orderId: `SO-PROD-B-${suffix}`,
        orderDate: "2026-05-03",
        customerEmail: fixtureA.customerEmail,
        items: [{ productName: fixtureB.productName, quantity: 1 }],
      });
      const missingProductValue = `Missing Product ${suffix}`;
      const missingProduct = await callTool(tokenA.accessToken, 10, "create_order", {
        orderId: `SO-PROD-N-${suffix}`,
        orderDate: "2026-05-03",
        customerEmail: fixtureA.customerEmail,
        items: [{ productName: missingProductValue, quantity: 1 }],
      });
      expect(otherProduct.isError).toBe(true);
      expect(missingProduct.isError).toBe(true);
      expect(otherProduct.structuredContent).toBeUndefined();
      expect(missingProduct.structuredContent).toBeUndefined();
      expect(textOf(otherProduct)).toContain(fixtureB.productName);
      expect(textOf(otherProduct).replaceAll(fixtureB.productName, "<product>")).toBe(
        textOf(missingProduct).replaceAll(missingProductValue, "<product>"),
      );

      for (const log of errorLogs) {
        for (const marker of [...markersB, missingEmailValue, missingProductValue]) {
          expect(log).not.toContain(marker);
        }
      }

      // B's rows are unchanged apart from the extra order inserted for this test.
      const bCounts = await withDirectClient(directDatabaseUrl, async (client) => {
        const result = await client.query<{
          categories: number;
          customers: number;
          products: number;
          orders: number;
          order_items: number;
          flat_sales: number;
        }>(
          `SELECT (SELECT count(*)::int FROM public.categories WHERE org_id = $1) AS categories,
                  (SELECT count(*)::int FROM public.customers WHERE org_id = $1) AS customers,
                  (SELECT count(*)::int FROM public.products WHERE org_id = $1) AS products,
                  (SELECT count(*)::int FROM public.orders WHERE org_id = $1) AS orders,
                  (SELECT count(*)::int FROM public.order_items WHERE org_id = $1) AS order_items,
                  (SELECT count(*)::int FROM staging.flat_sales WHERE org_id = $1) AS flat_sales`,
          [fixtureB.orgId],
        );
        return result.rows[0];
      });
      expect(bCounts).toEqual({
        categories: 1,
        customers: 1,
        products: 1,
        orders: 2,
        order_items: 1,
        flat_sales: 1,
      });
    } finally {
      consoleSpy.mockRestore();
      await withDirect(async (client) => {
        await cleanupCompanyRows(client, fixtureA.orgId);
        await cleanupCompanyRows(client, fixtureB.orgId);
      });
    }
  }, 300_000);

  it("query-shape check: every business query matches owner (RLS bypassed) and connector (RLS enforced)", async () => {
    const suffix = crypto.randomUUID().slice(0, 8);
    const fixtureA = companyA(suffix, `org_test_shape_a_${suffix}`);
    const fixtureB = companyB(suffix, `org_test_shape_b_${suffix}`);

    const listQuery = buildListOrdersQuery(fixtureA.orgId, { limit: 20 }, undefined);
    const queries = [
      ...Object.entries(SALES_QUESTION_DEFINITIONS).flatMap(([question, definition]) => [
        {
          name: `answer:${question}:normalized`,
          text: definition.normalizedSql,
          params: [fixtureA.orgId],
        },
        {
          name: `answer:${question}:flat`,
          text: definition.flatSql,
          params: [fixtureA.orgId],
        },
      ]),
      {
        name: "compare:unmatched_flat_products",
        text: UNMATCHED_FLAT_PRODUCTS_SQL,
        params: [fixtureA.orgId],
      },
      { name: "compare:city_drift", text: CITY_DRIFT_SQL, params: [fixtureA.orgId] },
      { name: "compare:totals", text: TOTALS_SQL, params: [fixtureA.orgId] },
      { name: "list_orders", text: listQuery.text, params: listQuery.params },
      { name: "summary:month", text: monthlyRevenueSql({ limit: 13 }), params: [fixtureA.orgId] },
      { name: "summary:product", text: topProductsSql({ limit: 11 }), params: [fixtureA.orgId] },
      { name: "summary:customer", text: bestCustomersSql({ limit: 11 }), params: [fixtureA.orgId] },
      { name: "summary:totals", text: salesTotalsSql(), params: [fixtureA.orgId] },
      {
        name: "create_order:customer_by_other_email",
        text: CREATE_ORDER_CUSTOMER_SQL,
        params: [fixtureA.orgId, fixtureB.customerEmail],
      },
      {
        name: "create_order:products_by_other_name",
        text: CREATE_ORDER_PRODUCTS_SQL,
        params: [fixtureA.orgId, [fixtureB.productName]],
      },
      {
        name: "create_order:stored_items_other_order",
        text: CREATE_ORDER_STORED_ITEMS_SQL,
        params: [fixtureA.orgId, fixtureB.orderId],
      },
      {
        name: "create_order:totals_other_order",
        text: CREATE_ORDER_TOTALS_SQL,
        params: [fixtureA.orgId, fixtureB.orderId],
      },
    ];

    try {
      await withDirect(async (client) => {
        await insertCompanyFixture(client, fixtureA);
        await insertCompanyFixture(client, fixtureB);
      });

      const ownerRows = await withDirectClient(directDatabaseUrl, async (client) => {
        const rows: unknown[][] = [];
        for (const query of queries) {
          const result = await client.query(query.text, query.params);
          rows.push(result.rows);
        }
        return rows;
      });

      const connectorRows = await forTenant(
        fixtureA.orgId,
        env.HYPERDRIVE.connectionString,
        async (client) => {
          const rows: unknown[][] = [];
          for (const query of queries) {
            const result = await client.query(query.text, query.params);
            rows.push(result.rows);
          }
          return rows;
        },
      );

      expect(connectorRows).toHaveLength(queries.length);
      for (const [index, query] of queries.entries()) {
        expect(
          connectorRows[index],
          `${query.name} owner result differs from connector result`,
        ).toEqual(ownerRows[index]);
      }

      // Control: a query with no org_id filter differs between the owner
      // (RLS bypassed, sees A and B) and the connector (RLS hides B), which is
      // exactly how this check catches a missing org_id predicate. The data
      // matrix alone cannot see this because it runs only as the connector.
      const controlSql =
        "SELECT org_id, customer_email FROM public.customers ORDER BY org_id, customer_email";
      const ownerControl = await withDirectClient(directDatabaseUrl, async (client) => {
        const result = await client.query<{ org_id: string; customer_email: string }>(controlSql);
        return result.rows;
      });
      const connectorControl = await forTenant(
        fixtureA.orgId,
        env.HYPERDRIVE.connectionString,
        async (client) => {
          const result = await client.query<{ org_id: string; customer_email: string }>(
            controlSql,
          );
          return result.rows;
        },
        { readOnly: true },
      );
      expect(ownerControl.length).toBeGreaterThan(connectorControl.length);
      expect(ownerControl.some((row) => row.customer_email === fixtureB.customerEmail)).toBe(true);
      expect(connectorControl).toEqual([
        { org_id: fixtureA.orgId, customer_email: fixtureA.customerEmail },
      ]);
    } finally {
      await withDirect(async (client) => {
        await cleanupCompanyRows(client, fixtureA.orgId);
        await cleanupCompanyRows(client, fixtureB.orgId);
      });
    }
  }, 240_000);
});
