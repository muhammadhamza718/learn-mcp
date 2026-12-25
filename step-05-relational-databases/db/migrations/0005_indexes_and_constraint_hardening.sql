-- 0005_indexes_and_constraint_hardening.sql
-- Production-readiness follow-up for the 3NF tables from 0004. This is a new
-- migration, not an edit of 0002-0004, so checksums on already-migrated
-- branches stay valid.
--
-- 1. Index every foreign key's referencing columns (with org_id first), plus
--    order_date for tenant-scoped date reports.
-- 2. Make customer email uniqueness case-insensitive.
-- 3. Reject text values that contain only whitespace (length(x) > 0 accepted
--    '   '). Constraint names stay the same so existing checks still point at
--    them.

CREATE INDEX orders_org_id_customer_id_idx
  ON public.orders (org_id, customer_id);

CREATE INDEX orders_org_id_order_date_idx
  ON public.orders (org_id, order_date);

CREATE INDEX products_org_id_category_id_idx
  ON public.products (org_id, category_id);

CREATE INDEX order_items_org_id_product_id_idx
  ON public.order_items (org_id, product_id);

-- Keep the exact-match UNIQUE (org_id, customer_email) constraint and add a
-- case-insensitive unique index for addresses that differ only by case.
CREATE UNIQUE INDEX customers_org_id_lower_customer_email_key
  ON public.customers (org_id, lower(customer_email));

ALTER TABLE public.customers
  DROP CONSTRAINT customers_org_id_check,
  DROP CONSTRAINT customers_customer_name_check,
  DROP CONSTRAINT customers_customer_email_check,
  DROP CONSTRAINT customers_customer_city_check;

ALTER TABLE public.customers
  ADD CONSTRAINT customers_org_id_check CHECK (org_id ~ '[^[:space:]]'),
  ADD CONSTRAINT customers_customer_name_check CHECK (customer_name ~ '[^[:space:]]'),
  ADD CONSTRAINT customers_customer_email_check CHECK (customer_email ~ '[^[:space:]]'),
  ADD CONSTRAINT customers_customer_city_check CHECK (customer_city ~ '[^[:space:]]');

ALTER TABLE public.categories
  DROP CONSTRAINT categories_org_id_check,
  DROP CONSTRAINT categories_category_name_check;

ALTER TABLE public.categories
  ADD CONSTRAINT categories_org_id_check CHECK (org_id ~ '[^[:space:]]'),
  ADD CONSTRAINT categories_category_name_check CHECK (category_name ~ '[^[:space:]]');

ALTER TABLE public.products
  DROP CONSTRAINT products_org_id_check,
  DROP CONSTRAINT products_product_name_check;

ALTER TABLE public.products
  ADD CONSTRAINT products_org_id_check CHECK (org_id ~ '[^[:space:]]'),
  ADD CONSTRAINT products_product_name_check CHECK (product_name ~ '[^[:space:]]');

ALTER TABLE public.orders
  DROP CONSTRAINT orders_org_id_check,
  DROP CONSTRAINT orders_order_id_check;

ALTER TABLE public.orders
  ADD CONSTRAINT orders_org_id_check CHECK (org_id ~ '[^[:space:]]'),
  ADD CONSTRAINT orders_order_id_check CHECK (order_id ~ '[^[:space:]]');

ALTER TABLE public.order_items
  DROP CONSTRAINT order_items_org_id_check,
  DROP CONSTRAINT order_items_order_id_check;

ALTER TABLE public.order_items
  ADD CONSTRAINT order_items_org_id_check CHECK (org_id ~ '[^[:space:]]'),
  ADD CONSTRAINT order_items_order_id_check CHECK (order_id ~ '[^[:space:]]');
