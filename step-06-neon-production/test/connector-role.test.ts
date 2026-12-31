import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, inject, it } from "vitest";
import { DEMO_ORG_ID } from "../db/seed";
import { setTransactionTenant } from "./helpers/sales-fixtures";

const directDatabaseUrl = inject("testDirectDatabaseUrl");
const connectorRoleMigrationSql = inject("connectorRoleMigrationSql");
const ROLE = "mcp_connector";

async function withClient<T>(
  connectionString: string,
  run: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ connectionString });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function expectPermissionDenied(
  client: Client,
  sql: string,
  params: unknown[] = [],
): Promise<void> {
  await client.query("SAVEPOINT expect_denied");
  let caught: unknown;
  try {
    await client.query(sql, params);
  } catch (error) {
    caught = error;
  }
  await client.query("ROLLBACK TO SAVEPOINT expect_denied");
  expect(caught, `expected PostgreSQL to deny: ${sql}`).toBeDefined();
  expect((caught as { code?: string }).code, `error code for: ${sql}`).toBe("42501");
}

describe("least-privilege mcp_connector role", () => {
  it("has LOGIN but no superuser, createdb, createrole or replication attributes", async () => {
    const result = await withClient(directDatabaseUrl, (client) =>
      client.query<{
        rolname: string;
        rolsuper: boolean;
        rolcanlogin: boolean;
        rolcreatedb: boolean;
        rolcreaterole: boolean;
        rolreplication: boolean;
        rolbypassrls: boolean;
      }>(
        `SELECT rolname, rolsuper, rolcanlogin, rolcreatedb, rolcreaterole,
                rolreplication, rolbypassrls
           FROM pg_catalog.pg_roles
          WHERE rolname = $1`,
        [ROLE],
      ),
    );

    expect(result.rows).toEqual([
      {
        rolname: ROLE,
        rolsuper: false,
        rolcanlogin: true,
        rolcreatedb: false,
        rolcreaterole: false,
        rolreplication: false,
        rolbypassrls: false,
      },
    ]);
  });

  it("keeps rolbypassrls false so row-level security can apply to the connector", async () => {
    const result = await withClient(directDatabaseUrl, (client) =>
      client.query<{ rolbypassrls: boolean }>(
        "SELECT rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = $1",
        [ROLE],
      ),
    );

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]?.rolbypassrls).toBe(false);
  });

  it("is not a member of neon_superuser or any other role", async () => {
    const result = await withClient(directDatabaseUrl, (client) =>
      client.query<{
        granted_role: string;
        admin_option: boolean;
        inherit_option: boolean;
        set_option: boolean;
      }>(
        `SELECT granted.rolname AS granted_role,
                membership.admin_option,
                membership.inherit_option,
                membership.set_option
           FROM pg_catalog.pg_auth_members membership
           JOIN pg_catalog.pg_roles granted ON granted.oid = membership.roleid
           JOIN pg_catalog.pg_roles member ON member.oid = membership.member
          WHERE member.rolname = $1
          ORDER BY granted.rolname`,
        [ROLE],
      ),
    );

    expect(result.rows).toEqual([]);
  });

  it("grants CONNECT and schema USAGE without database CREATE or schema CREATE", async () => {
    const result = await withClient(directDatabaseUrl, (client) =>
      client.query<{
        db_connect: boolean;
        db_create: boolean;
        public_usage: boolean;
        public_create: boolean;
        staging_usage: boolean;
        staging_create: boolean;
      }>(`
        SELECT has_database_privilege('${ROLE}'::name, 'neondb', 'CONNECT') AS db_connect,
               has_database_privilege('${ROLE}'::name, 'neondb', 'CREATE') AS db_create,
               has_schema_privilege('${ROLE}'::name, 'public', 'USAGE') AS public_usage,
               has_schema_privilege('${ROLE}'::name, 'public', 'CREATE') AS public_create,
               has_schema_privilege('${ROLE}'::name, 'staging', 'USAGE') AS staging_usage,
               has_schema_privilege('${ROLE}'::name, 'staging', 'CREATE') AS staging_create
      `),
    );

    expect(result.rows[0]).toEqual({
      db_connect: true,
      db_create: false,
      public_usage: true,
      public_create: false,
      staging_usage: true,
      staging_create: false,
    });
  });

  it("grants only the allowed table, TRUNCATE, REFERENCES and TRIGGER privileges", async () => {
    const result = await withClient(directDatabaseUrl, (client) =>
      client.query<{
        table_name: string;
        can_select: boolean;
        can_insert: boolean;
        can_update: boolean;
        can_delete: boolean;
        can_truncate: boolean;
        can_reference: boolean;
        can_trigger: boolean;
      }>(`
        SELECT n.nspname || '.' || c.relname AS table_name,
               has_table_privilege('${ROLE}'::name, c.oid, 'SELECT') AS can_select,
               has_table_privilege('${ROLE}'::name, c.oid, 'INSERT') AS can_insert,
               has_table_privilege('${ROLE}'::name, c.oid, 'UPDATE') AS can_update,
               has_table_privilege('${ROLE}'::name, c.oid, 'DELETE') AS can_delete,
               has_table_privilege('${ROLE}'::name, c.oid, 'TRUNCATE') AS can_truncate,
               has_table_privilege('${ROLE}'::name, c.oid, 'REFERENCES') AS can_reference,
               has_table_privilege('${ROLE}'::name, c.oid, 'TRIGGER') AS can_trigger
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname IN ('public', 'staging')
           AND c.relkind IN ('r', 'p')
         ORDER BY 1
      `),
    );

    const businessTable = (tableName: string) => ({
      table_name: tableName,
      can_select: true,
      can_insert: true,
      can_update: true,
      can_delete: true,
      can_truncate: false,
      can_reference: false,
      can_trigger: false,
    });
    const readOnlyTable = (tableName: string) => ({
      table_name: tableName,
      can_select: true,
      can_insert: false,
      can_update: false,
      can_delete: false,
      can_truncate: false,
      can_reference: false,
      can_trigger: false,
    });
    const noAccessTable = (tableName: string) => ({
      table_name: tableName,
      can_select: false,
      can_insert: false,
      can_update: false,
      can_delete: false,
      can_truncate: false,
      can_reference: false,
      can_trigger: false,
    });

    expect(result.rows).toEqual([
      businessTable("public.categories"),
      businessTable("public.customers"),
      businessTable("public.order_items"),
      businessTable("public.orders"),
      businessTable("public.products"),
      noAccessTable("public.schema_migrations"),
      readOnlyTable("staging.flat_sales"),
    ]);
  });

  it("grants sequence privileges only for the three public identity sequences", async () => {
    const result = await withClient(directDatabaseUrl, (client) =>
      client.query<{
        sequence_name: string;
        can_usage: boolean;
        can_select: boolean;
        can_update: boolean;
      }>(`
        SELECT n.nspname || '.' || c.relname AS sequence_name,
               has_sequence_privilege('${ROLE}'::name, c.oid, 'USAGE') AS can_usage,
               has_sequence_privilege('${ROLE}'::name, c.oid, 'SELECT') AS can_select,
               has_sequence_privilege('${ROLE}'::name, c.oid, 'UPDATE') AS can_update
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname IN ('public', 'staging')
           AND c.relkind = 'S'
         ORDER BY 1
      `),
    );

    const grantedSequence = (sequenceName: string) => ({
      sequence_name: sequenceName,
      can_usage: true,
      can_select: true,
      can_update: false,
    });
    const noSequenceAccess = (sequenceName: string) => ({
      sequence_name: sequenceName,
      can_usage: false,
      can_select: false,
      can_update: false,
    });

    expect(result.rows).toEqual([
      grantedSequence("public.categories_category_id_seq"),
      grantedSequence("public.customers_customer_id_seq"),
      grantedSequence("public.products_product_id_seq"),
      noSequenceAccess("staging.flat_sales_row_id_seq"),
    ]);
  });

  // Locally this binding carries the direct test-branch URL from
  // CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE, not Cloudflare's
  // deployed Hyperdrive proxy.
  it("reads and writes public business rows via the local connector login, but cannot change schema, truncate or write staging", async () => {
    await withClient(env.HYPERDRIVE.connectionString, async (client) => {
      const identity = await client.query<{ current_role: string; session_role: string }>(
        "SELECT current_user AS current_role, session_user AS session_role",
      );
      expect(identity.rows[0]).toEqual({ current_role: ROLE, session_role: ROLE });

      await client.query("BEGIN");
      try {
        await setTransactionTenant(client, DEMO_ORG_ID);
        const counts = await client.query<{
          customers: number;
          categories: number;
          products: number;
          orders: number;
          order_items: number;
          flat_sales: number;
        }>(`
          SELECT (SELECT count(*)::int FROM public.customers) AS customers,
                 (SELECT count(*)::int FROM public.categories) AS categories,
                 (SELECT count(*)::int FROM public.products) AS products,
                 (SELECT count(*)::int FROM public.orders) AS orders,
                 (SELECT count(*)::int FROM public.order_items) AS order_items,
                 (SELECT count(*)::int FROM staging.flat_sales) AS flat_sales
        `);
        expect(counts.rows[0]).toEqual({
          customers: 40,
          categories: 8,
          products: 25,
          orders: 180,
          order_items: 353,
          flat_sales: 350,
        });
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
      }

      const orgId = `org_test_connector_${crypto.randomUUID()}`;
      const orderId = `SO-CONNECTOR-${crypto.randomUUID().slice(0, 8)}`;

      await client.query("BEGIN");
      try {
        await setTransactionTenant(client, orgId);
        const category = await client.query<{ id: string }>(
          `INSERT INTO public.categories (org_id, category_name)
           VALUES ($1, 'Connector Probe Category')
           RETURNING category_id::text AS id`,
          [orgId],
        );
        const categoryId = category.rows[0]?.id;
        const customer = await client.query<{ id: string }>(
          `INSERT INTO public.customers (org_id, customer_name, customer_email, customer_city)
           VALUES ($1, 'Connector Probe Customer', 'connector.probe@example.test', 'Austin')
           RETURNING customer_id::text AS id`,
          [orgId],
        );
        const customerId = customer.rows[0]?.id;
        const product = await client.query<{ id: string }>(
          `INSERT INTO public.products (org_id, product_name, category_id, unit_price)
           VALUES ($1, 'Connector Probe Product', $2, 12.50)
           RETURNING product_id::text AS id`,
          [orgId, categoryId],
        );
        const productId = product.rows[0]?.id;
        await client.query(
          `INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
           VALUES ($1, $2, DATE '2026-03-15', $3)`,
          [orgId, orderId, customerId],
        );
        await client.query(
          `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
           VALUES ($1, $2, $3, 1, 12.50)`,
          [orgId, orderId, productId],
        );

        await client.query(
          "UPDATE public.categories SET category_name = 'Connector Probe Category Updated' WHERE org_id = $1 AND category_id = $2",
          [orgId, categoryId],
        );
        await client.query(
          "UPDATE public.customers SET customer_city = 'Dallas' WHERE org_id = $1 AND customer_id = $2",
          [orgId, customerId],
        );
        await client.query(
          "UPDATE public.products SET unit_price = 13.00 WHERE org_id = $1 AND product_id = $2",
          [orgId, productId],
        );
        await client.query(
          "UPDATE public.orders SET order_date = DATE '2026-03-16' WHERE org_id = $1 AND order_id = $2",
          [orgId, orderId],
        );
        await client.query(
          "UPDATE public.order_items SET quantity = 2 WHERE org_id = $1 AND order_id = $2 AND product_id = $3",
          [orgId, orderId, productId],
        );

        await client.query(
          "DELETE FROM public.order_items WHERE org_id = $1 AND order_id = $2 AND product_id = $3",
          [orgId, orderId, productId],
        );
        await client.query("DELETE FROM public.orders WHERE org_id = $1 AND order_id = $2", [
          orgId,
          orderId,
        ]);
        await client.query("DELETE FROM public.products WHERE org_id = $1 AND product_id = $2", [
          orgId,
          productId,
        ]);
        await client.query("DELETE FROM public.customers WHERE org_id = $1 AND customer_id = $2", [
          orgId,
          customerId,
        ]);
        await client.query("DELETE FROM public.categories WHERE org_id = $1 AND category_id = $2", [
          orgId,
          categoryId,
        ]);

        const remaining = await client.query<{
          categories: number;
          customers: number;
          products: number;
          orders: number;
          order_items: number;
        }>(
          `SELECT (SELECT count(*)::int FROM public.categories WHERE org_id = $1) AS categories,
                  (SELECT count(*)::int FROM public.customers WHERE org_id = $1) AS customers,
                  (SELECT count(*)::int FROM public.products WHERE org_id = $1) AS products,
                  (SELECT count(*)::int FROM public.orders WHERE org_id = $1) AS orders,
                  (SELECT count(*)::int FROM public.order_items WHERE org_id = $1) AS order_items`,
          [orgId],
        );
        expect(remaining.rows[0]).toEqual({
          categories: 0,
          customers: 0,
          products: 0,
          orders: 0,
          order_items: 0,
        });
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
      }

      await client.query("BEGIN");
      try {
        await setTransactionTenant(client, orgId);
        await expectPermissionDenied(
          client,
          `INSERT INTO staging.flat_sales
             (org_id, order_id, order_date, customer_name, customer_email, customer_city,
              product_name, product_category, unit_price, quantity)
           VALUES ($1, 'SO-CONNECTOR-DENIED', DATE '2026-01-01', 'Denied', 'denied@example.test',
                   'Austin', 'Denied Product', 'Denied Category', 1.00, 1)`,
          [orgId],
        );
        await expectPermissionDenied(
          client,
          "UPDATE staging.flat_sales SET quantity = quantity WHERE false",
        );
        await expectPermissionDenied(
          client,
          "DELETE FROM staging.flat_sales WHERE false",
        );
        await expectPermissionDenied(client, "TRUNCATE TABLE public.customers");
        await expectPermissionDenied(
          client,
          "CREATE TABLE public.connector_should_not_create (id integer)",
        );
        await expectPermissionDenied(
          client,
          "ALTER TABLE public.customers ADD COLUMN connector_should_not_alter integer",
        );
        await expectPermissionDenied(client, "DROP TABLE public.customers");
        await expectPermissionDenied(client, "CREATE SCHEMA connector_should_not_create");
        await expectPermissionDenied(client, `ALTER ROLE ${ROLE} BYPASSRLS`);
        await expectPermissionDenied(client, "SET ROLE neondb_owner");
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
      }
    });
  }, 60_000);

  it("re-runs the connector role migration without error on a safe existing role", async () => {
    await withClient(directDatabaseUrl, async (client) => {
      await client.query("BEGIN");
      try {
        await client.query(connectorRoleMigrationSql);
        const result = await client.query<{ rolbypassrls: boolean }>(
          "SELECT rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = $1",
          [ROLE],
        );
        expect(result.rows[0]?.rolbypassrls).toBe(false);
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
      }
    });
  });
});
