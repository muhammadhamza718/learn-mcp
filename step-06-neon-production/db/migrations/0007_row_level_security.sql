-- 0007_row_level_security.sql
-- Row-level security: ENABLE and FORCE on every business table, one
-- all-roles policy keyed to the transaction-local app.tenant_id setting,
-- TRUNCATE revocation, and hardening of objects that RLS does not protect.
--
-- Note on Neon: neondb_owner is a member of neon_superuser and inherits
-- BYPASSRLS, so owner-run migrations and seeds still see every row and
-- isolation must be tested through the least-privilege mcp_connector role.
-- FORCE RLS still makes the policies apply on any role without BYPASSRLS.

-- Step 1: Enable and force row-level security on every business table.
ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.customers FORCE ROW LEVEL SECURITY;
ALTER TABLE public.categories FORCE ROW LEVEL SECURITY;
ALTER TABLE public.products FORCE ROW LEVEL SECURITY;
ALTER TABLE public.orders FORCE ROW LEVEL SECURITY;
ALTER TABLE public.order_items FORCE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales FORCE ROW LEVEL SECURITY;

-- Step 2: Create one permissive policy for all roles on each business table.
-- USING hides other companies' rows from reads, updates and deletes.
-- WITH CHECK refuses writes for another company. Both use the same predicate.
-- With app.tenant_id unset, current_setting(..., true) is NULL and the
-- comparison is never true, so no rows are visible or writable.
DO $$
DECLARE
  target record;
BEGIN
  FOR target IN
    SELECT *
      FROM (VALUES
        ('public', 'customers'),
        ('public', 'categories'),
        ('public', 'products'),
        ('public', 'orders'),
        ('public', 'order_items'),
        ('staging', 'flat_sales')
      ) AS tables(schema_name, table_name)
  LOOP
    EXECUTE format(
      'DROP POLICY IF EXISTS org_id_policy ON %I.%I',
      target.schema_name,
      target.table_name
    );
    EXECUTE format(
      'CREATE POLICY org_id_policy ON %I.%I
         FOR ALL
         TO PUBLIC
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      target.schema_name,
      target.table_name
    );
  END LOOP;
END
$$;

-- Step 3: Revoke TRUNCATE from PUBLIC, the connector role and the owner.
-- RLS does not apply to TRUNCATE, so remove the right itself. Revoking from
-- the owner also keeps the owner from truncating via table ownership.
REVOKE TRUNCATE ON TABLE public.customers FROM PUBLIC, mcp_connector, CURRENT_USER;
REVOKE TRUNCATE ON TABLE public.categories FROM PUBLIC, mcp_connector, CURRENT_USER;
REVOKE TRUNCATE ON TABLE public.products FROM PUBLIC, mcp_connector, CURRENT_USER;
REVOKE TRUNCATE ON TABLE public.orders FROM PUBLIC, mcp_connector, CURRENT_USER;
REVOKE TRUNCATE ON TABLE public.order_items FROM PUBLIC, mcp_connector, CURRENT_USER;
REVOKE TRUNCATE ON TABLE staging.flat_sales FROM PUBLIC, mcp_connector, CURRENT_USER;

-- Step 4: Close objects that row-level security cannot protect:
--   * SECURITY DEFINER functions execute with the owner's rights and can
--     bypass RLS policies, so revoke EXECUTE from PUBLIC and mcp_connector
--     and stop new functions created by the owner from inheriting a PUBLIC grant.
--   * Views without security_invoker run with the view owner's rights.
--   * Materialized views store a copy of rows and do not apply RLS at read time.
--
-- Revoke every such reachable object from PUBLIC and mcp_connector. The
-- preflight check and tests also verify none remains reachable.
DO $$
DECLARE
  fn record;
  view_record record;
BEGIN
  FOR fn IN
    SELECT n.nspname AS schema_name,
           p.proname AS function_name,
           pg_get_function_identity_arguments(p.oid) AS identity_arguments
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname IN ('public', 'staging')
       AND p.prosecdef
  LOOP
    EXECUTE format(
      'REVOKE EXECUTE ON FUNCTION %I.%I(%s) FROM PUBLIC, mcp_connector',
      fn.schema_name,
      fn.function_name,
      fn.identity_arguments
    );
  END LOOP;

  FOR view_record IN
    SELECT n.nspname AS schema_name,
           c.relname AS view_name
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname IN ('public', 'staging')
       AND c.relkind = 'v'
       AND NOT EXISTS (
         SELECT 1
           FROM unnest(coalesce(c.reloptions, ARRAY[]::text[])) AS option
          WHERE option ~* '^security_invoker=(true|on|1)$'
       )
  LOOP
    EXECUTE format(
      'REVOKE ALL PRIVILEGES ON TABLE %I.%I FROM PUBLIC, mcp_connector',
      view_record.schema_name,
      view_record.view_name
    );
  END LOOP;

  FOR view_record IN
    SELECT n.nspname AS schema_name,
           c.relname AS view_name
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname IN ('public', 'staging')
       AND c.relkind = 'm'
  LOOP
    EXECUTE format(
      'REVOKE ALL PRIVILEGES ON TABLE %I.%I FROM PUBLIC, mcp_connector',
      view_record.schema_name,
      view_record.view_name
    );
  END LOOP;
END
$$;

-- PostgreSQL (including Neon) stores this default for the role that runs
-- migrations. The schema-qualified form was observed to be a no-op here, so
-- use the database-wide form; new owner-created functions start with no
-- PUBLIC EXECUTE grant, and mcp_connector therefore cannot reach them.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- Step 5: Document the policy on each business table.
COMMENT ON TABLE public.customers IS 'RLS: org_id = current_setting(''app.tenant_id'', true)';
COMMENT ON TABLE public.categories IS 'RLS: org_id = current_setting(''app.tenant_id'', true)';
COMMENT ON TABLE public.products IS 'RLS: org_id = current_setting(''app.tenant_id'', true)';
COMMENT ON TABLE public.orders IS 'RLS: org_id = current_setting(''app.tenant_id'', true)';
COMMENT ON TABLE public.order_items IS 'RLS: org_id = current_setting(''app.tenant_id'', true)';
COMMENT ON TABLE staging.flat_sales IS 'RLS: org_id = current_setting(''app.tenant_id'', true)';
