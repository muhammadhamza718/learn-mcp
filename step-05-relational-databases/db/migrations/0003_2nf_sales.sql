-- 0003_2nf_sales.sql
-- Second normal form (2NF): in a table with a composite key, every non-key
-- column depends on the whole key, not only part of it.
--
-- staging.sales_1nf has the key (org_id, order_id, product_name). Two kinds
-- of column depend on only part of that key:
--   * order_date and the customer columns depend on (org_id, order_id), not
--     on the product, so they move to public.orders.
--   * product_category and the catalog unit_price depend on the product, not
--     on the order, so they move to public.products.
-- What is left, quantity and the price charged, belongs to the order line:
-- public.order_items, keyed by (org_id, order_id, product_id).
--
-- A copy on purpose: order_items.unit_price is the price charged on that
-- sale, copied from products.unit_price when the sale happens. It is not a
-- 3NF violation to remove later, because a later catalog price change must
-- not rewrite what a customer was already charged.
--
-- Every key and foreign key includes org_id, so no row can point at another
-- company's row. The intermediate staging.sales_1nf table is dropped once
-- the 2NF tables are filled and checked.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM staging.sales_1nf
    GROUP BY org_id, order_id
    HAVING count(DISTINCT order_date) > 1
        OR count(DISTINCT customer_name) > 1
        OR count(DISTINCT customer_email) > 1
        OR count(DISTINCT customer_city) > 1
  ) THEN
    RAISE EXCEPTION
      '2NF check failed: an order has more than one date or customer detail across its lines.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM staging.sales_1nf
    GROUP BY org_id, product_name
    HAVING count(DISTINCT product_category) > 1
        OR count(DISTINCT unit_price) > 1
  ) THEN
    RAISE EXCEPTION
      '2NF check failed: a product has more than one category or current price across order lines.';
  END IF;
END $$;

CREATE TABLE public.orders (
  org_id         text NOT NULL,
  order_id       text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  CONSTRAINT orders_pkey PRIMARY KEY (org_id, order_id),
  CONSTRAINT orders_org_id_check CHECK (length(org_id) > 0),
  CONSTRAINT orders_order_id_check CHECK (length(order_id) > 0),
  CONSTRAINT orders_customer_name_check CHECK (length(customer_name) > 0),
  CONSTRAINT orders_customer_email_check CHECK (length(customer_email) > 0),
  CONSTRAINT orders_customer_city_check CHECK (length(customer_city) > 0)
);

CREATE TABLE public.products (
  org_id           text NOT NULL,
  product_id       bigint GENERATED ALWAYS AS IDENTITY,
  product_name     text NOT NULL,
  product_category text NOT NULL,
  unit_price       numeric(10, 2) NOT NULL,
  CONSTRAINT products_pkey PRIMARY KEY (org_id, product_id),
  CONSTRAINT products_org_id_product_name_key UNIQUE (org_id, product_name),
  CONSTRAINT products_org_id_check CHECK (length(org_id) > 0),
  CONSTRAINT products_product_name_check CHECK (length(product_name) > 0),
  CONSTRAINT products_product_category_check CHECK (length(product_category) > 0),
  CONSTRAINT products_unit_price_check CHECK (unit_price >= 0)
);

CREATE TABLE public.order_items (
  org_id     text NOT NULL,
  order_id   text NOT NULL,
  product_id bigint NOT NULL,
  quantity   integer NOT NULL,
  unit_price numeric(10, 2) NOT NULL,
  CONSTRAINT order_items_pkey PRIMARY KEY (org_id, order_id, product_id),
  CONSTRAINT order_items_order_fkey FOREIGN KEY (org_id, order_id)
    REFERENCES public.orders (org_id, order_id),
  CONSTRAINT order_items_product_fkey FOREIGN KEY (org_id, product_id)
    REFERENCES public.products (org_id, product_id),
  CONSTRAINT order_items_org_id_check CHECK (length(org_id) > 0),
  CONSTRAINT order_items_order_id_check CHECK (length(order_id) > 0),
  CONSTRAINT order_items_quantity_check CHECK (quantity > 0),
  CONSTRAINT order_items_unit_price_check CHECK (unit_price >= 0)
);

-- One row per order: order facts and (for now, until 3NF) the customer
-- details that depend on the order.
INSERT INTO public.orders
  (org_id, order_id, order_date, customer_name, customer_email, customer_city)
SELECT DISTINCT org_id, order_id, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf
ORDER BY org_id, order_id;

-- One row per product: product facts (and, until 3NF, the category name).
INSERT INTO public.products (org_id, product_name, product_category, unit_price)
SELECT DISTINCT org_id, product_name, product_category, unit_price
FROM staging.sales_1nf
ORDER BY org_id, product_name;

-- One row per product on an order: quantity and the price charged.
INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT l.org_id, l.order_id, p.product_id, l.quantity, l.unit_price
FROM staging.sales_1nf l
JOIN public.products p
  ON p.org_id = l.org_id
 AND p.product_name = l.product_name;

DO $$
DECLARE
  nf_stats record;
  line_stats record;
BEGIN
  IF (SELECT count(*) FROM public.orders)
       <> (SELECT count(*) FROM (SELECT DISTINCT org_id, order_id FROM staging.sales_1nf) d) THEN
    RAISE EXCEPTION '2NF check failed: orders count does not match the distinct orders in 1NF.';
  END IF;

  IF (SELECT count(*) FROM public.products)
       <> (SELECT count(*) FROM (SELECT DISTINCT org_id, product_name FROM staging.sales_1nf) d) THEN
    RAISE EXCEPTION '2NF check failed: products count does not match the distinct products in 1NF.';
  END IF;

  SELECT count(*)::int AS rows,
         sum(quantity)::int AS units,
         round(sum(unit_price * quantity), 2)::text AS revenue
    INTO nf_stats
    FROM staging.sales_1nf;

  SELECT count(*)::int AS rows,
         sum(quantity)::int AS units,
         round(sum(unit_price * quantity), 2)::text AS revenue
    INTO line_stats
    FROM public.order_items;

  IF line_stats.rows IS DISTINCT FROM nf_stats.rows
     OR line_stats.units IS DISTINCT FROM nf_stats.units
     OR line_stats.revenue IS DISTINCT FROM nf_stats.revenue THEN
    RAISE EXCEPTION
      '2NF check failed: order line totals changed (rows % -> %, units % -> %, revenue % -> %).',
      nf_stats.rows, line_stats.rows, nf_stats.units, line_stats.units,
      nf_stats.revenue, line_stats.revenue;
  END IF;

  IF (SELECT count(*)
      FROM public.order_items oi
      JOIN public.orders o
        ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      JOIN public.products p
        ON p.org_id = oi.org_id AND p.product_id = oi.product_id)
       <> (SELECT count(*) FROM public.order_items) THEN
    RAISE EXCEPTION '2NF check failed: an order item does not link to its order and product.';
  END IF;
END $$;

DROP TABLE staging.sales_1nf;
