-- 0004_3nf_sales.sql
-- Third normal form (3NF): no non-key column depends on another non-key
-- column; every fact is stored once, in the table it describes.
--
-- Two transitive dependencies are left after 0003:
--   * In public.orders, customer_name, customer_email and customer_city
--     depend on the customer (customer_email), not on the order. They move to
--     public.customers, and orders keeps a customer_id.
--   * In public.products, product_category is a fact about the category that
--     repeats on every product. Categories move to public.categories, and
--     products keeps a category_id.
--
-- Customer city rule: a customer has one city on their most recent order
-- (order_date DESC, then order_id DESC as a deterministic tie-break). For
-- Maya Patel the latest order is the Denver one, so her customer row says
-- Denver; the earlier Columbus city stays visible only in the flat
-- spreadsheet. That choice and its evidence are recorded in NOTES.md.
--
-- Every primary key and foreign key includes org_id. Composite foreign keys
-- make a row pointing at another company's row impossible.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.orders
    GROUP BY org_id, customer_email
    HAVING count(DISTINCT customer_name) > 1
  ) THEN
    RAISE EXCEPTION
      '3NF check failed: one customer_email has more than one customer_name in orders.';
  END IF;
END $$;

CREATE TABLE public.customers (
  org_id         text NOT NULL,
  customer_id    bigint GENERATED ALWAYS AS IDENTITY,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  CONSTRAINT customers_pkey PRIMARY KEY (org_id, customer_id),
  CONSTRAINT customers_org_id_customer_email_key UNIQUE (org_id, customer_email),
  CONSTRAINT customers_org_id_check CHECK (length(org_id) > 0),
  CONSTRAINT customers_customer_name_check CHECK (length(customer_name) > 0),
  CONSTRAINT customers_customer_email_check CHECK (length(customer_email) > 0),
  CONSTRAINT customers_customer_city_check CHECK (length(customer_city) > 0)
);

CREATE TABLE public.categories (
  org_id        text NOT NULL,
  category_id   bigint GENERATED ALWAYS AS IDENTITY,
  category_name text NOT NULL,
  CONSTRAINT categories_pkey PRIMARY KEY (org_id, category_id),
  CONSTRAINT categories_org_id_category_name_key UNIQUE (org_id, category_name),
  CONSTRAINT categories_org_id_check CHECK (length(org_id) > 0),
  CONSTRAINT categories_category_name_check CHECK (length(category_name) > 0)
);

-- One row per customer; the latest order decides the current city.
INSERT INTO public.customers (org_id, customer_name, customer_email, customer_city)
SELECT DISTINCT ON (org_id, customer_email)
       org_id, customer_name, customer_email, customer_city
FROM public.orders
ORDER BY org_id, customer_email, order_date DESC, order_id DESC;

INSERT INTO public.categories (org_id, category_name)
SELECT DISTINCT org_id, product_category
FROM public.products
ORDER BY org_id, product_category;

DO $$
BEGIN
  IF (SELECT count(*) FROM public.customers)
       <> (SELECT count(*) FROM (SELECT DISTINCT org_id, customer_email FROM public.orders) d) THEN
    RAISE EXCEPTION '3NF check failed: customers count does not match the distinct customers in orders.';
  END IF;

  IF (SELECT count(*) FROM public.categories)
       <> (SELECT count(*) FROM (SELECT DISTINCT org_id, product_category FROM public.products) d) THEN
    RAISE EXCEPTION '3NF check failed: categories count does not match the distinct categories in products.';
  END IF;
END $$;

-- Replace the repeated customer columns on orders with a customer_id key.
ALTER TABLE public.orders ADD COLUMN customer_id bigint;

UPDATE public.orders o
SET customer_id = c.customer_id
FROM public.customers c
WHERE c.org_id = o.org_id
  AND c.customer_email = o.customer_email;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.orders WHERE customer_id IS NULL) THEN
    RAISE EXCEPTION '3NF check failed: an order could not be matched to a customer.';
  END IF;
END $$;

ALTER TABLE public.orders ALTER COLUMN customer_id SET NOT NULL;
ALTER TABLE public.orders
  ADD CONSTRAINT orders_customer_fkey FOREIGN KEY (org_id, customer_id)
  REFERENCES public.customers (org_id, customer_id);
ALTER TABLE public.orders
  DROP COLUMN customer_name,
  DROP COLUMN customer_email,
  DROP COLUMN customer_city;

-- Replace the repeated product_category column on products with a category_id key.
ALTER TABLE public.products ADD COLUMN category_id bigint;

UPDATE public.products p
SET category_id = c.category_id
FROM public.categories c
WHERE c.org_id = p.org_id
  AND c.category_name = p.product_category;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.products WHERE category_id IS NULL) THEN
    RAISE EXCEPTION '3NF check failed: a product could not be matched to a category.';
  END IF;
END $$;

ALTER TABLE public.products ALTER COLUMN category_id SET NOT NULL;
ALTER TABLE public.products
  ADD CONSTRAINT products_category_fkey FOREIGN KEY (org_id, category_id)
  REFERENCES public.categories (org_id, category_id);
ALTER TABLE public.products DROP COLUMN product_category;

-- End-state checks: every row links within its own company, and money and
-- unit totals still match the untouched flat spreadsheet.
DO $$
DECLARE
  flat_stats record;
  line_stats record;
BEGIN
  IF (SELECT count(*)
      FROM public.orders o
      JOIN public.customers c
        ON c.org_id = o.org_id AND c.customer_id = o.customer_id)
       <> (SELECT count(*) FROM public.orders) THEN
    RAISE EXCEPTION '3NF check failed: an order does not link to a customer in the same company.';
  END IF;

  IF (SELECT count(*)
      FROM public.products p
      JOIN public.categories c
        ON c.org_id = p.org_id AND c.category_id = p.category_id)
       <> (SELECT count(*) FROM public.products) THEN
    RAISE EXCEPTION '3NF check failed: a product does not link to a category in the same company.';
  END IF;

  IF (SELECT count(*)
      FROM public.order_items oi
      JOIN public.orders o
        ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      JOIN public.products p
        ON p.org_id = oi.org_id AND p.product_id = oi.product_id)
       <> (SELECT count(*) FROM public.order_items) THEN
    RAISE EXCEPTION '3NF check failed: an order item does not link to its order and product in the same company.';
  END IF;

  SELECT sum(quantity)::int AS units,
         round(sum(unit_price * quantity), 2)::text AS revenue
    INTO flat_stats
    FROM staging.flat_sales;

  SELECT sum(quantity)::int AS units,
         round(sum(unit_price * quantity), 2)::text AS revenue
    INTO line_stats
    FROM public.order_items;

  IF line_stats.units IS DISTINCT FROM flat_stats.units
     OR line_stats.revenue IS DISTINCT FROM flat_stats.revenue THEN
    RAISE EXCEPTION '3NF check failed: order item totals differ from the flat spreadsheet.';
  END IF;
END $$;
