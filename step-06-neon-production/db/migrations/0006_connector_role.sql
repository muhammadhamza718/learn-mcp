-- 0006_connector_role.sql
-- Least-privilege role for the Worker (through Hyperdrive).
--
-- Create the role here, in SQL, not in the Neon console or API: roles made
-- there are added to neon_superuser and inherit BYPASSRLS, which skips every
-- row-level security policy. The owner role (neondb_owner) runs migrations and
-- owns every object; the connector role gets only the rights below.
--
-- No password is stored in this file. scripts/db-role-password.ts sets it from
-- the git-ignored connector connection string in the env file.

DO $$
DECLARE
  existing record;
BEGIN
  SELECT rolsuper,
         rolcanlogin,
         rolcreatedb,
         rolcreaterole,
         rolreplication,
         rolbypassrls
    INTO existing
    FROM pg_catalog.pg_roles
   WHERE rolname = 'mcp_connector';

  IF NOT FOUND THEN
    CREATE ROLE mcp_connector
      LOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION
      NOBYPASSRLS;
  ELSIF existing.rolsuper
     OR NOT existing.rolcanlogin
     OR existing.rolcreatedb
     OR existing.rolcreaterole
     OR existing.rolreplication
     OR existing.rolbypassrls THEN
    RAISE EXCEPTION
      'Role mcp_connector already exists with unsafe attributes. Recreate it with this migration instead of using a console-created role.';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members g
      JOIN pg_catalog.pg_roles granted ON granted.oid = g.roleid
      JOIN pg_catalog.pg_roles member ON member.oid = g.member
     WHERE granted.rolname = 'neon_superuser'
       AND member.rolname = 'mcp_connector'
  ) THEN
    RAISE EXCEPTION
      'Role mcp_connector must not be a member of neon_superuser: it would inherit BYPASSRLS.';
  END IF;
END
$$;

-- Re-grant from a clean slate so re-running this migration on a branch cannot
-- leave extra privileges behind.
REVOKE ALL PRIVILEGES ON DATABASE neondb FROM mcp_connector;
GRANT CONNECT ON DATABASE neondb TO mcp_connector;

REVOKE ALL PRIVILEGES ON SCHEMA public, staging FROM mcp_connector;
GRANT USAGE ON SCHEMA public, staging TO mcp_connector;

REVOKE ALL PRIVILEGES ON TABLE
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items
  FROM mcp_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items
  TO mcp_connector;

-- Identity columns draw their generated ids from these sequences on INSERT.
REVOKE ALL PRIVILEGES ON SEQUENCE
  public.customers_customer_id_seq,
  public.categories_category_id_seq,
  public.products_product_id_seq
  FROM mcp_connector;
GRANT USAGE, SELECT ON SEQUENCE
  public.customers_customer_id_seq,
  public.categories_category_id_seq,
  public.products_product_id_seq
  TO mcp_connector;

REVOKE ALL PRIVILEGES ON TABLE staging.flat_sales FROM mcp_connector;
GRANT SELECT ON TABLE staging.flat_sales TO mcp_connector;
