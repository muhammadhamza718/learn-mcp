# Step 05 notes: Relational Databases on Neon

Live server: https://learn-mcp-step-05.<your-subdomain>.workers.dev/mcp
Route: On my own
Hours: in class ___ · at home ___ · total ___

## What I built and how to run it

- Migrations live in `db/migrations/` and are applied with `npm run db:migrate` (dev branch, uses `DATABASE_URL_UNPOOLED` from `.env.local`). There are four: `0001_staging_flat_sales.sql` (the flat spreadsheet), `0002_1nf_sales.sql`, `0003_2nf_sales.sql` and `0004_3nf_sales.sql` (normalization to 3NF). Tests use a separate Neon test branch via `npm test` (`.env.test` declares `TEST_BRANCH_NAME=step-05-test`).
- Demo data can be copied into a company with `npm run db:seed -- --org <orgId>`. It copies the demo company's flat spreadsheet and all five normalized tables into one target company, maps the natural keys to that company's new identity IDs, replaces any earlier copy in one transaction, and reports the count per table.
- `npm run db:demo:anomalies` runs the self-asserting flat-spreadsheet anomaly demonstrations below; every change it makes is rolled back and the table fingerprint is checked before and after. It still shows the problems in `staging.flat_sales`, which is kept unchanged as the comparison baseline.
- `npm run db:verify` runs 21 read-only checks against the dev branch: the four applied migration checksums; the `staging.flat_sales` columns, constraints, indexes, dataset, monthly revenue and planted anomalies; the normalized tables, columns, keys and constraints, indexes, counts, monthly revenue, 1NF split, Maya Patel city rule and row links; and no test schemas or stray proof/test organisations.
- The migration, seed, anomaly and verify CLIs refuse the `production` branch (or any branch that is not `step-05…` unless explicitly allowed), and the test global setup refuses to reset a branch unless `.env.test` declares `TEST_BRANCH_NAME=step-05-test` and its endpoints differ from the dev files.

## My decisions

- **Schema placement.** The five final tables live in `public` (`customers`, `categories`, `products`, `orders`, `order_items`). `staging` keeps the untouched `staging.flat_sales` spreadsheet (needed later for `compare_designs`). The intermediate `staging.sales_1nf` table exists only between `0002` and `0003` and is dropped in `0003` once the 2NF tables are filled and checked.
- **Keys and constraints.** `order_id` stays the natural text key (for example `SO-2026-0001`). `customers.customer_id`, `products.product_id` and `categories.category_id` are `bigint generated always as identity`. Every primary key, unique constraint and foreign key includes `org_id`, so two companies can use the same natural key or order ID, but no row can point at another company's row. Every column is `NOT NULL`; text and IDs have non-empty `CHECK`s; prices and quantities have `CHECK (unit_price >= 0)` and `CHECK (quantity > 0)`; and `(org_id, customer_email)`, `(org_id, product_name)`, `(org_id, category_name)` are `UNIQUE`. No extra rules (such as email format or order-ID patterns) were invented.
- **Two price columns, on purpose.** `products.unit_price` is the current catalog price. `order_items.unit_price` is a copy of the price charged on that sale (copied from the product when the order line is created). It is deliberately kept on the order line: a later catalog price change must not rewrite what a customer was already charged. A test changes `products.unit_price` inside a rolled-back transaction and confirms historical `order_items.unit_price` stays unchanged.
- **Maya Patel's city.** The data has two Columbus orders (January and February) and two Denver orders (September and October) for `maya.patel@example.com`. The rule is latest order wins, ordered by `order_date DESC, order_id DESC`; her latest order is `SO-2026-0127` on 2026-10-09, so `customers` stores one Maya Patel row with **Denver**. The older Columbus city stays only in the flat spreadsheet. The rule and its result are asserted by a migration check, a Vitest test and `db:verify`.
- **Seed scope.** `seedCompanyFromDemo` copies `staging.flat_sales` and all five normalized tables from `org_demo_stockroom` into the target org in one transaction. It creates new identity IDs for the target and maps them through the natural keys (customer email, category name, product name, order ID, product on order). It deletes any previous copy for that target first, so running it twice gives the same rows. It refuses the demo company itself, keeps the branch guard, and reports copied counts for each of the six tables.

## The flat spreadsheet (`staging.flat_sales`)

The first migration, `db/migrations/0001_staging_flat_sales.sql`, creates the `staging` schema and a deliberately flat table, `staging.flat_sales`: one row per order line for calendar year 2026, with the customer's details and the product's details repeated on every row. It loads one demo company, `org_demo_stockroom`. There are no foreign keys and no customer, product or order tables yet; that is the point of the starting point.

### Columns

| Column | Type | Notes |
| --- | --- | --- |
| `row_id` | `bigint` identity, primary key | Row number in the sheet |
| `org_id` | `text not null` | Company that owns the row (`org_demo_stockroom` for the demo data); `check (length(org_id) > 0)` |
| `order_id` | `text not null` | e.g. `SO-2026-0001`; repeated on every line of the order |
| `order_date` | `date not null` | Date of the order; same on every line |
| `customer_name` | `text not null` | Repeated on every order of that customer |
| `customer_email` | `text not null` | Repeated; identifies the customer in the flat sheet |
| `customer_city` | `text not null` | Repeated on every order; drifts when the customer moves |
| `product_name` | `text not null` | One product, or several products in one cell (the 1NF violation) |
| `product_category` | `text not null` | Repeated on every sale of the product |
| `unit_price` | `numeric(10,2) not null` | `check (unit_price >= 0)`; repeated on every sale |
| `quantity` | `integer not null` | `check (quantity > 0)` |

### Dataset summary

| Measure | Value |
| --- | --- |
| Order lines (rows) | 350 |
| Orders (`SO-2026-0001` … `SO-2026-0180`) | 180 |
| Customers (distinct `customer_email`) | 40 |
| Distinct `product_name` values | 26 (25 real products plus one combined cell) |
| Categories | 8 |
| Units | 1,576 |
| Revenue | $61,426.35 |
| Date range | 2026-01-05 to 2026-12-20 |

Orders per month (Q4 is the busy season): 12, 12, 13, 13, 14, 13, 14, 14, 15, 17, 21, 22.

### Planted anomalies

| Anomaly | What was planted | Why it is a problem |
| --- | --- | --- |
| 1NF violation | Three orders (`SO-2026-0031`, `SO-2026-0082`, `SO-2026-0143`) put two products in one cell: `product_name = 'Desk Organizer, Pen Cup'`, quantity 2, at 18.00 each | A `GROUP BY product_name` treats the combined string as its own product, so the two real products' sales are missing from their totals |
| Update anomaly | Maya Patel (`maya.patel@example.com`) has two orders from Columbus (January, February) and two from Denver (September, October) | The same fact (her city) is stored on every row. Updating one order's copy leaves her in two cities; updating every row by hand can miss some |
| Insert anomaly | Every row needs an order and a product, and all of those columns are `NOT NULL` | A new customer cannot be saved until they place an order, and a new product cannot be saved until someone buys it |
| Delete anomaly (customer) | `SO-2026-0179` is the only order for Elena Vasquez | Deleting that order erases her from the spreadsheet: the customer has no independent existence |
| Delete anomaly (product) | `SO-2026-0180` is the only order containing Portable Camp Lantern | Deleting that order removes the product from the catalog in the spreadsheet |

Total revenue stays the same after normalization: the split of the combined cell keeps `18.00 × 2 = 36.00` per row, so `compare_designs` differences will be about what each design can answer, not lost money.

### Query output: `npm run db:demo:anomalies`

```text
staging.flat_sales anomalies (demo company: org_demo_stockroom)

0. Snapshot of the flat spreadsheet
-----------------------------------
  rows | orders | customers | product_values | categories | units | revenue  | first_order | last_order
  -----+--------+-----------+----------------+------------+-------+----------+-------------+-----------
  350  | 180    | 40        | 26             | 8          | 1576  | 61426.35 | 2026-01-05  | 2026-12-20

1. 1NF anomaly - several products in one cell
---------------------------------------------
  order_id     | order_date | customer_name  | product_name            | product_category | unit_price | quantity
  -------------+------------+----------------+-------------------------+------------------+------------+---------
  SO-2026-0031 | 2026-03-16 | Samuel Adeyemi | Desk Organizer, Pen Cup | Office Supplies  | 18.00      | 2
  SO-2026-0082 | 2026-07-08 | Oliver Bennett | Desk Organizer, Pen Cup | Office Supplies  | 18.00      | 2
  SO-2026-0143 | 2026-11-10 | Liam Carter    | Desk Organizer, Pen Cup | Office Supplies  | 18.00      | 2

  'Desk Organizer, Pen Cup' is grouped as its own product: 3 lines, 6 units, $108.00.
  The two real products do not include those 3 sales in their own totals:
  product_name            | lines | units | revenue
  ------------------------+-------+-------+--------
  Desk Organizer          | 25    | 121   | 2178.00
  Desk Organizer, Pen Cup | 3     | 6     | 108.00
  Pen Cup                 | 15    | 60    | 1080.00

  Top 8 products grouped by product_name:
  product_name                | units | revenue
  ----------------------------+-------+---------
  Noise-Cancelling Headphones | 80    | 11920.00
  Floor Lamp                  | 78    | 9204.00
  Ergonomic Footrest          | 69    | 3726.00
  Packable Picnic Blanket     | 75    | 3300.00
  Pour-Over Kettle            | 67    | 3216.00
  Mechanical Keyboard         | 35    | 3115.00
  LED Desk Lamp               | 66    | 2772.00
  Ceramic Bowl Set            | 75    | 2737.50

2. Update anomaly - the same customer, two cities
-------------------------------------------------
  customer_name | customer_email         | customer_city | orders | first_order | last_order | revenue
  --------------+------------------------+---------------+--------+-------------+------------+--------
  Maya Patel    | maya.patel@example.com | Columbus      | 2      | 2026-01-19  | 2026-02-28 | 493.93
  Maya Patel    | maya.patel@example.com | Denver        | 2      | 2026-09-20  | 2026-10-09 | 708.00
  Customers whose rows disagree on city: 1 (Maya Patel).

  Now suppose liam.carter@example.com moves and one order is updated (inside a transaction, then rolled back):
  Updating only order SO-2026-0015 of Liam Carter (Liam Carter currently lives in Portland):
  rows updated: 1
  Liam Carter's rows now say:
  customer_city | lines | orders
  --------------+-------+-------
  Portland      | 11    | 6
  Seattle       | 1     | 1
  (rolled back; Liam is back in one city)

3. Insert anomaly - a customer cannot exist without an order
------------------------------------------------------------
  Trying to add a new customer with no order yet:
  Insert failed: [23502] null value in column "order_id" of relation "flat_sales" violates not-null constraint
  To save Jordan Lee you would have to invent an order and a product, and a product cannot be added until someone orders it.

4. Delete anomaly - deleting an order erases a customer and a product
---------------------------------------------------------------------
  elena.vasquez@example.com: rows before=1, deleted with order SO-2026-0179=1, rows after=0
  'Portable Camp Lantern': rows before=1, deleted with order SO-2026-0180=1, rows after=0
  (rolled back) total rows for the demo company are back to 350

Integrity: demo table fingerprint unchanged before/after (rows=350, revenue=61426.35, md5=f8670bcdefd0e580590fa3328f512082).
All anomaly checks passed.
```

### How normalization fixes each problem (brief)

- **1NF** — split the combined cell so each cell holds one value, one product per order line. The two products become their own line rows, so product totals are accurate. (Detailed walkthrough and migration in `0002`.)
- **2NF** — remove facts that depend on only part of a key. Customer details belong to a customer, not to each order line; product details belong to a product. (Migration in `0003`.)
- **3NF** — remove facts that depend on another non-key column. A product's category and a customer's city are stored once in their own tables. Updating Maya's city becomes one `UPDATE`, and customers and products can exist with no orders. (Migration in `0004`.)

## Verification proof (2026-12-25)

Every run below used the real CLIs against Neon branches. No connection strings or secrets are recorded here.

### 1. Migrations from an empty Neon branch

Created a disposable branch `step-05-proof-20261225` from clean `step-05`, then:

- Before migrating: `non-system schemas: public`, `user tables: (none)`.
- Ran `node scripts/db-migrate.ts` against that branch's unpooled URL:

```text
Applied 1 migration(s):
  + 0001_staging_flat_sales.sql
0 already applied.
```

- Ran `node scripts/db-verify.ts` against the same branch: **12 checks passed, 0 failed**, including the independent migration SHA-256, all 11 columns, the PK and three CHECK constraints, both indexes, dataset totals, monthly revenue, all three anomaly groups, and zero test schemas. First lines:

```text
PASS  branch guard: NEON_BRANCH="step-05-proof-20261225" is a step-05 branch
PASS  migrations: 0001_staging_flat_sales.sql sha256=9a75e897dbde02e6e8d54f1aff71a6e7cf7d8495469c8d46626f58b1c3cdb535
PASS  columns: 11 columns match expected names, types, NOT NULL and row_id identity; unit_price is numeric(10,2)
PASS  constraints: flat_sales_org_id_check: CHECK ((length(org_id) > 0)); flat_sales_pkey: PRIMARY KEY (row_id); flat_sales_quantity_check: CHECK ((quantity > 0)); flat_sales_unit_price_check: CHECK ((unit_price >= (0)::numeric))
PASS  indexes: flat_sales_org_idx, flat_sales_pkey
PASS  dataset: 350 rows, 180 orders, 40 customers, 26 product values, 8 categories, 1,576 units, $61,426.35, 2026-01-05 to 2026-12-20
...
12 check(s) passed, 0 failed.
```

- Rerun: `No pending migrations (1 already applied).`
- Tampered the applied checksum (1 row) and reran → exit 1 with:
  `Migration 0001_staging_flat_sales.sql was modified after it was applied (checksum mismatch). Add a new migration instead.`
- Deleted the disposable branch; `neon branches list` showed only `production`, `step-05`, `step-05-dev` and `step-05-test`.

### 2. Constraints enforced by Postgres

Ran four invalid inserts against dev, each rolled back:

```text
REJECTED  quantity = 0: [23514] constraint flat_sales_quantity_check
REJECTED  unit_price = -1: [23514] constraint flat_sales_unit_price_check
REJECTED  empty org_id: [23514] constraint flat_sales_org_id_check
REJECTED  NULL customer_city: [23502] null value in column "customer_city" of relation "flat_sales" violates not-null constraint
Rows left for org_proof_constraints_...: 0
Demo rows after probes: 350
All 4 constraint probes rejected as expected; 0 rows left.
```

### 3. Anomaly demo is self-asserting and rollback-safe

`npm run db:demo:anomalies` now throws (exit 1) if any expected result deviates, instead of printing "UNEXPECTED". It exited 0 with:

```text
Integrity: demo table fingerprint unchanged before/after (rows=350, revenue=61426.35, md5=f8670bcdefd0e580590fa3328f512082).
All anomaly checks passed.
```

### 4. Seed is an exact, idempotent copy

Used the documented `npm run db:seed -- --org org_proof_seed_20261225` twice, then compared the target with the demo company:

```text
Seeded org "org_proof_seed_20261225": copied 350 flat sales row(s) from the demo company.
DEMO  : rows=350 orders=180 customers=40 units=1576 revenue=61426.35 2026-01-05..2026-12-20
TARGET: rows=350 orders=180 customers=40 units=1576 revenue=61426.35 2026-01-05..2026-12-20
SYMMETRIC DIFF: only in demo=0, only in target=0
ORGS: org_demo_stockroom=350, org_proof_seed_20261225=350
```

Ran the same seed a second time and repeated the check: identical output, still 350 rows (`only in demo=0, only in target=0`). Cleanup:

```text
CLEANUP: deleted 350 rows for org_proof_seed_20261225
ORGS AFTER CLEANUP: org_demo_stockroom=350
```

`npm run db:verify` after cleanup: **12 checks passed, 0 failed**, with `orgs on this branch: ["org_demo_stockroom"]`.

### 5. Failure paths and secret safety

```text
BOGUS URL: Could not connect to the database (ECONNREFUSED). Check DATABASE_URL_UNPOOLED.
secret appeared in output: False
MISSING ENV: Missing DATABASE_URL_UNPOOLED. Run this script through "npm run db:migrate", which loads the right env file.
PRODUCTION BRANCH REFUSAL migrate: Refusing to run against the protected branch "production". Use a step-05 branch (for example step-05-dev).
PRODUCTION BRANCH REFUSAL seed: Refusing to run against the protected branch "production". Use a step-05 branch (for example step-05-dev).
SEED DEMO ORG REFUSAL: Org org_demo_stockroom is the demo company. Choose the company that should receive the sample data.
```

All listed failures exited with status 1.

### 6. Tests and branch isolation

- `npm test` → `Test Files  14 passed (14)`, `Tests  84 passed (84)`; global setup printed `[test-db] Rebuilt "step-05-test" schemas; applied 1 migration(s).`
- Dev table fingerprint before and after the test run was identical:
  `{"rows":350,"revenue":"61426.35","md5":"f8670bcdefd0e580590fa3328f512082"}`.
- Isolation check:

```text
dev NEON_BRANCH: step-05-dev
test TEST_BRANCH_NAME: step-05-test
dev and test pooled endpoints equal: false
dev and test direct endpoints equal: false
test branch marker: step05-test-run (1)
test branch demo rows: 350
Isolation proof checks passed.
```

### 7. Typecheck, build and runtime

- `npm run typecheck` → exit 0.
- `npm run build` → exit 0 (`Build complete`).
- `npm run dev` + `GET http://127.0.0.1:8787/health` → HTTP 200:
  `{"ok":true,"database":{"database":"neondb","serverTime":"2026-12-25 15:18:09.473895+00"}}`
  Server stopped afterward; port 8787 no longer listening.

## Normalizing the flat spreadsheet (1NF → 2NF → 3NF)

_To be completed: rule, columns, migration and result for each normal form, plus the Mermaid ER diagram._

## Practice

_To be completed._

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
