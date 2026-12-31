-- 0002_1nf_sales.sql
-- First normal form (1NF): each cell holds one value, and there are no
-- repeating groups.
--
-- Violation: staging.flat_sales.product_name stores two products in one cell
-- ('Desk Organizer, Pen Cup') on SO-2026-0031, SO-2026-0082 and SO-2026-0143.
-- Each of those rows has quantity 2 (one Desk Organizer and one Pen Cup at
-- 18.00 each).
--
-- This migration creates staging.sales_1nf, copies every other row unchanged,
-- and splits each combined row into two rows, one product per cell, keeping
-- the order key, dates, customer details and money totals unchanged.
--
-- staging.flat_sales is left untouched: it stays as the "before" spreadsheet
-- for comparison in later steps. staging.sales_1nf is replaced in 0003 once
-- the 2NF tables have been filled.
--
-- The new key is (org_id, order_id, product_name): one line per product on an
-- order. This is the composite key that 0003 (2NF) removes partial
-- dependencies from.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM staging.flat_sales
    WHERE product_name LIKE '%,%'
      AND product_name <> 'Desk Organizer, Pen Cup'
  ) THEN
    RAISE EXCEPTION
      'Unexpected product name with a comma in staging.flat_sales; define how to split it before applying 1NF.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM staging.flat_sales
    WHERE product_name = 'Desk Organizer, Pen Cup'
      AND quantity <> 2
  ) THEN
    RAISE EXCEPTION
      'Combined product rows must have quantity 2 (one of each product) before applying 1NF.';
  END IF;
END $$;

CREATE TABLE staging.sales_1nf (
  org_id           text NOT NULL CHECK (length(org_id) > 0),
  order_id         text NOT NULL CHECK (length(order_id) > 0),
  order_date       date NOT NULL,
  customer_name    text NOT NULL CHECK (length(customer_name) > 0),
  customer_email   text NOT NULL CHECK (length(customer_email) > 0),
  customer_city    text NOT NULL CHECK (length(customer_city) > 0),
  product_name     text NOT NULL CHECK (length(product_name) > 0),
  product_category text NOT NULL CHECK (length(product_category) > 0),
  unit_price       numeric(10, 2) NOT NULL CHECK (unit_price >= 0),
  quantity         integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_id, product_name)
);

-- Rows that already hold one product in the cell are copied as they are.
INSERT INTO staging.sales_1nf
  (org_id, order_id, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, unit_price, quantity)
SELECT org_id, order_id, order_date, customer_name, customer_email, customer_city,
       product_name, product_category, unit_price, quantity
FROM staging.flat_sales
WHERE product_name <> 'Desk Organizer, Pen Cup';

-- Each combined cell becomes two lines, one for each product, at quantity 1
-- each and the same unit price, so 2 x 18.00 = 36.00 per order is preserved.
INSERT INTO staging.sales_1nf
  (org_id, order_id, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, unit_price, quantity)
SELECT f.org_id, f.order_id, f.order_date, f.customer_name, f.customer_email,
       f.customer_city, split.product_name, f.product_category, f.unit_price,
       f.quantity / 2
FROM staging.flat_sales f
CROSS JOIN LATERAL (
  VALUES ('Desk Organizer'), ('Pen Cup')
) AS split(product_name)
WHERE f.product_name = 'Desk Organizer, Pen Cup';

DO $$
DECLARE
  combined_count integer;
  flat_stats record;
  nf_stats record;
BEGIN
  IF EXISTS (SELECT 1 FROM staging.sales_1nf WHERE product_name LIKE '%,%') THEN
    RAISE EXCEPTION '1NF check failed: a product_name cell still holds more than one value.';
  END IF;

  SELECT count(*)::int INTO combined_count
  FROM staging.flat_sales
  WHERE product_name = 'Desk Organizer, Pen Cup';

  SELECT count(*)::int AS rows,
         sum(quantity)::int AS units,
         round(sum(unit_price * quantity), 2)::text AS revenue
    INTO flat_stats
    FROM staging.flat_sales;

  SELECT count(*)::int AS rows,
         sum(quantity)::int AS units,
         round(sum(unit_price * quantity), 2)::text AS revenue
    INTO nf_stats
    FROM staging.sales_1nf;

  IF nf_stats.rows <> flat_stats.rows + combined_count THEN
    RAISE EXCEPTION '1NF check failed: expected % rows, found %.',
      flat_stats.rows + combined_count, nf_stats.rows;
  END IF;

  IF nf_stats.units IS DISTINCT FROM flat_stats.units
     OR nf_stats.revenue IS DISTINCT FROM flat_stats.revenue THEN
    RAISE EXCEPTION '1NF check failed: totals changed (units % -> %, revenue % -> %).',
      flat_stats.units, nf_stats.units, flat_stats.revenue, nf_stats.revenue;
  END IF;

  IF (SELECT count(*) FROM staging.sales_1nf WHERE product_name = 'Desk Organizer')
       <> (SELECT count(*) FROM staging.flat_sales WHERE product_name = 'Desk Organizer') + combined_count THEN
    RAISE EXCEPTION '1NF check failed: Desk Organizer row count is not the old rows plus the split rows.';
  END IF;

  IF (SELECT count(*) FROM staging.sales_1nf WHERE product_name = 'Pen Cup')
       <> (SELECT count(*) FROM staging.flat_sales WHERE product_name = 'Pen Cup') + combined_count THEN
    RAISE EXCEPTION '1NF check failed: Pen Cup row count is not the old rows plus the split rows.';
  END IF;
END $$;
