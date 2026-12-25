# Step 05 notes: Relational Databases on Neon

Live server: https://learn-mcp-step-05.<your-subdomain>.workers.dev/mcp
Route: On my own
Hours: in class ___ · at home ___ · total ___

## What I built and how to run it

- Migrations live in `db/migrations/` and are applied with `npm run db:migrate` (dev branch, uses `DATABASE_URL_UNPOOLED` from `.env.local`). There are five: `0001_staging_flat_sales.sql` (the flat spreadsheet), `0002_1nf_sales.sql`, `0003_2nf_sales.sql` and `0004_3nf_sales.sql` (normalization to 3NF), and `0005_indexes_and_constraint_hardening.sql` (FK/date indexes, case-insensitive email uniqueness, whitespace-only text checks). Tests use a separate Neon test branch via `npm test` (`.env.test` declares `TEST_BRANCH_NAME=step-05-test`, `TEST_BRANCH_ID`; `.env.local` declares `NEON_BRANCH_ID`). Test files run one at a time (`fileParallelism: false`) because they share that one remote test branch.
- Demo data can be copied into a company with `npm run db:seed -- --org <orgId>`. It copies the demo company's flat spreadsheet and all five normalized tables into one target company, maps natural keys to that company's new identity IDs, refuses a target that already has rows unless `--replace` is passed, runs under a transaction advisory lock for that company, verifies copied counts and totals against the demo before `COMMIT`, and reports the count per table.
- `npm run db:demo:anomalies` runs the self-asserting flat-spreadsheet anomaly demonstrations below; every change it makes is rolled back and the table fingerprint is checked before and after. It still shows the problems in `staging.flat_sales`, which is kept unchanged as the comparison baseline.
- `npm run db:verify` runs 21 read-only checks against the dev branch: the five applied migration checksums; the `staging.flat_sales` columns, constraints, indexes, dataset, monthly revenue and planted anomalies; the normalized tables, columns, 27 constraints, 13 indexes, counts, monthly revenue, 1NF split, Maya Patel city rule and row links; and no test schemas or stray proof/test organisations.
- The migration, seed, anomaly and verify CLIs refuse the `production` branch (or any branch that is not `step-05…` unless explicitly allowed). They also check the live Neon connection: the server-reported `neon.branch_id` and `neon.endpoint_id` must match `NEON_BRANCH_ID` (or `TEST_BRANCH_ID` in test mode) and the connection URL's endpoint, so a stale or mismatched connection string cannot slip past the name check. The test global setup requires `.env.test` to declare `TEST_BRANCH_NAME=step-05-test` and endpoints different from the dev files. Direct sessions also set `lock_timeout=5s`, `statement_timeout=60s` and `idle_in_transaction_session_timeout=60s`.

## My decisions

- **Schema placement.** The five final tables live in `public` (`customers`, `categories`, `products`, `orders`, `order_items`). `staging` keeps the untouched `staging.flat_sales` spreadsheet (needed later for `compare_designs`). The intermediate `staging.sales_1nf` table exists only between `0002` and `0003` and is dropped in `0003` once the 2NF tables are filled and checked.
- **Keys and constraints.** `order_id` stays the natural text key (for example `SO-2026-0001`). `customers.customer_id`, `products.product_id` and `categories.category_id` are `bigint generated always as identity`. Every primary key, unique constraint and foreign key includes `org_id`, so two companies can use the same natural key or order ID, but no row can point at another company's row. Every column is `NOT NULL`; text and IDs have non-empty `CHECK`s, tightened in `0005` to `~ '[^[:space:]]'` so whitespace-only text is rejected; prices and quantities have `CHECK (unit_price >= 0)` and `CHECK (quantity > 0)`; and `(org_id, customer_email)`, `(org_id, product_name)`, `(org_id, category_name)` are `UNIQUE`. `0005` also adds the case-insensitive unique index on `(org_id, lower(customer_email))` and supporting indexes for the composite foreign keys and order dates. No extra rules (such as a full email format or order-ID pattern) were invented.
- **Two price columns, on purpose.** `products.unit_price` is the current catalog price. `order_items.unit_price` is a copy of the price charged on that sale (copied from the product when the order line is created). It is deliberately kept on the order line: a later catalog price change must not rewrite what a customer was already charged. A test changes `products.unit_price` inside a rolled-back transaction and confirms historical `order_items.unit_price` stays unchanged.
- **Maya Patel's city.** The data has two Columbus orders (January and February) and two Denver orders (September and October) for `maya.patel@example.com`. The rule is latest order wins, ordered by `order_date DESC, order_id DESC`; her latest order is `SO-2026-0127` on 2026-10-09, so `customers` stores one Maya Patel row with **Denver**. The older Columbus city stays only in the flat spreadsheet. The rule and its result are asserted by a migration check, a Vitest test and `db:verify`.
- **Seed scope.** `seedCompanyFromDemo` copies `staging.flat_sales` and all five normalized tables from `org_demo_stockroom` into the target org in one transaction. It validates the target org ID (`^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$` after trimming), refuses the demo company itself, keeps the branch guard, and takes a transaction advisory lock keyed by the target org. It refuses a target that already has rows unless `--replace` (or `{ replace: true }`) is passed; with it, old rows are deleted children-first and the copy is replaced rather than duplicated. It creates new identity IDs for the target and maps them through the natural keys (customer email, category name, product name, order ID, product on order). Before `COMMIT` it asserts the copied row counts and the unit/revenue totals for all six tables match the demo company, then reports the per-table counts. Re-running with `--replace` gives the same exact copy, and the demo company is never changed.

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

## Phase 2 verification proof (2026-12-25, historical: flat spreadsheet only)

This section records the proof as it was run during Phase 2, when only `0001_staging_flat_sales.sql` existed. Its counts (`12 checks`, `84 tests`, `1 migration`, port `8787`) are historical; the current five-migration state and final proof are below.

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

## Phase 3 verification proof (2026-12-25)

All runs below used the real CLIs against Neon branches. No connection strings or secrets are recorded here.

### 1. Fresh-branch migration proof

Created a disposable branch `step-05-proof-20261225b` from clean `step-05`, checked that it had only schema `public` and no user tables, then applied all migrations with its unpooled URL:

```text
Applied 5 migration(s):
  + 0001_staging_flat_sales.sql
  + 0002_1nf_sales.sql
  + 0003_2nf_sales.sql
  + 0004_3nf_sales.sql
  + 0005_indexes_and_constraint_hardening.sql
0 already applied.
```

`node scripts/db-verify.ts` on that fresh branch: **21 check(s) passed, 0 failed.** Key lines:

```text
PASS  migrations: 0001_staging_flat_sales.sql sha256=9a75e897dbde02e6e8d54f1aff71a6e7cf7d8495469c8d46626f58b1c3cdb535; 0002_1nf_sales.sql sha256=6a5f379c259f1eb5954ef219e0fd0d2c08d6cbe0b2b371f010a662f6fc80f657; 0003_2nf_sales.sql sha256=aeb4475fee4e76201fb538013a1f6eff11c7476ee4c43478d121c19bf415cc64; 0004_3nf_sales.sql sha256=d00b6acc3f85a07abd53d021079565028afa5fddc5a09b6aa9c318f509dfa66c; 0005_indexes_and_constraint_hardening.sql sha256=c0e656382403b2f986e92cabb0e8ec7dc728348999c1de8bdb6f5d07e45eabc5
PASS  normalized tables: public has categories, customers, order_items, orders, products (plus schema_migrations); staging has flat_sales only; staging.sales_1nf is gone
PASS  normalized constraints: 27 constraints: 5 composite PKs, 4 composite FKs, 3 composite UNIQUEs, 15 CHECKs (text checks reject blank values); every key includes org_id
PASS  normalized indexes: 13 indexes (5 PKs + 3 UNIQUE constraints + 1 case-insensitive email unique index + 4 FK supporting/date indexes)
PASS  normalized dataset: 40 customers, 8 categories, 25 products, 180 orders, 353 order items, 1,576 units, $61,426.35, 2026-01-05 to 2026-12-20; 0 other-org rows
PASS  no stray proof/test orgs: orgs on this branch: ["org_demo_stockroom"] (checked all 6 tables); stray proof/test rows: 0
21 check(s) passed, 0 failed.
```

Rerunning `node scripts/db-migrate.ts` printed `No pending migrations (5 already applied).` Tampering with one recorded checksum and rerunning exited 1 with `Migration 0001_staging_flat_sales.sql was modified after it was applied (checksum mismatch). Add a new migration instead.` The disposable branch was then deleted.

### 2. Seed refusal, replacement, and cleanup

On the same proof branch, `node scripts/db-seed.ts --org org_proof_seed_20261225b` copied all six tables:

```text
Seeded org "org_proof_seed_20261225b": copied 350 flat sales, 40 customers, 8 categories, 25 products, 180 orders and 353 order items from the demo company.
```

Running it again without `--replace` exited 1 with `Org "org_proof_seed_20261225b" already has 956 row(s) in the sales tables. Re-run with --replace (or pass { replace: true }) to delete and replace its data.` Running it with `--replace` exited 0 and produced the same counts. A direct copy check on the target gave `{"flat_sales":350,"customers":40,"categories":8,"products":25,"orders":180,"order_items":353}` and `symmetric diff rows across 6 tables: 0`. The proof target was deleted afterward (`rows left for target: 0`), and `db-verify` was back to 21/21 with only `org_demo_stockroom`.

### 3. Constraint probes

Against `step-05-dev`, inside a transaction that was rolled back, 11 invalid writes were rejected with the expected SQLSTATE and constraint, and `rows_left=0` after rollback:

```text
REJECTED category name whitespace: [23514] categories_category_name_check
REJECTED product name whitespace: [23514] products_product_name_check
REJECTED org whitespace: [23514] categories_org_id_check
REJECTED case variant email in same org: [23505] customers_org_id_lower_customer_email_key
REJECTED quantity zero: [23514] order_items_quantity_check
REJECTED negative unit price: [23514] order_items_unit_price_check
REJECTED null city: [23502] null value in column "customer_city" of relation "customers" violates not-null constraint
REJECTED duplicate order id: [23505] orders_pkey
REJECTED cross-org customer FK: [23503] orders_customer_fkey
REJECTED cross-org category FK: [23503] products_category_fkey
REJECTED cross-org order item product FK: [23503] order_items_product_fkey
PROBES rejected=11 rows_left=0
DEMO flat rows=350
```

### 4. Dev migration and final checks

`step-05-dev` was migrated from 0001–0004 to 0005 with `node --env-file=.env.local scripts/db-migrate.ts`: `Applied 1 migration(s): + 0005_indexes_and_constraint_hardening.sql`, `4 already applied.` Then:

- `npm run db:verify` → **21 check(s) passed, 0 failed** (including 13 indexes, 27 constraints, 0 other-org rows, no test schema, only `org_demo_stockroom`).
- `npm run db:demo:anomalies` → `All anomaly checks passed.` with fingerprint unchanged (`rows=350, revenue=61426.35, md5=f8670bcdefd0e580590fa3328f512082`).
- `npm test` → `Test Files 15 passed (15)`, `Tests 98 passed (98)`, `[test-db] Rebuilt "step-05-test" schemas; applied 5 migration(s).` — no timeout, no socket-closed error.
- `npm run typecheck` → exit 0; `npm run build` → exit 0 (`Build complete`).
- `npm run dev` + `GET http://localhost:5173/health` → HTTP 200:
  `{"ok":true,"database":{"database":"neondb","serverTime":"2026-12-25 17:53:57.669283+00"}}`. The listener was on `[::1]:5173` only; `http://127.0.0.1:5173/health` refused. The server was stopped and port 5173 was no longer listening.

Neon branches after cleanup: `production` (untouched), `step-05` (clean base), `step-05-dev`, and `step-05-test`; the disposable proof branch was deleted.

## Normalizing the flat spreadsheet (1NF → 2NF → 3NF)

The starting point is `staging.flat_sales` (11 columns, primary key `row_id`), one row per order line with customer and product details repeated on every row. Each migration below follows the same pattern: the rule, the columns that break it, the migration that fixes it, and the result. `staging.flat_sales` is never edited; it stays as the before/comparison spreadsheet.

### 1NF — First Normal Form

- **Rule:** every column holds a single atomic value, there are no repeating groups, and each row can be identified by a key.
- **Violating columns:** `staging.flat_sales.product_name` holds two products in one cell — `'Desk Organizer, Pen Cup'` on `SO-2026-0031`, `SO-2026-0082` and `SO-2026-0143` (quantity 2, $18.00 each). A `GROUP BY product_name` treats that combined string as its own product, so the real products' totals are wrong. The other 10 columns are already atomic; the order line rows are the repeating unit that becomes the key.
- **Migration:** `0002_1nf_sales.sql` creates `staging.sales_1nf` with primary key `(org_id, order_id, product_name)`. It copies rows that already have one product, splits each combined row into two rows (`Desk Organizer` and `Pen Cup`, quantity 1 each at the same price), checks that no comma or combined product remains, and asserts row/unit/revenue totals. `350` source rows become `353` rows; units stay `1,576` and revenue stays `$61,426.35`.
- **Result:** `staging.sales_1nf` has one product per row. `Desk Organizer` now shows 28 lines / 124 units / $2,232.00 and `Pen Cup` 18 lines / 63 units / $1,134.00; the three combined orders are six lines of 1 unit at $18.00. This intermediate table is dropped in `0003` after the 2NF tables are filled.

### 2NF — Second Normal Form

- **Rule:** the table is in 1NF and every non-key column depends on the whole candidate key, not only part of it (no partial dependency on a composite key).
- **Violating columns:** `staging.sales_1nf` has the composite key `(org_id, order_id, product_name)`. `order_date`, `customer_name`, `customer_email` and `customer_city` depend only on `(org_id, order_id)`, not on which product is on the line. `product_category` and the catalog `unit_price` depend only on `(org_id, product_name)`, not on the order. `quantity` and the sale price depend on the whole key (which product on which order).
- **Migration:** `0003_2nf_sales.sql` creates three tables:
  - `public.orders` with primary key `(org_id, order_id)`, `order_date` and the customer columns (still together here until 3NF).
  - `public.products` with primary key `(org_id, product_id)` (`product_id` is `bigint generated always as identity`), unique natural key `(org_id, product_name)`, `product_category` (still here until 3NF) and current catalog `unit_price`.
  - `public.order_items` with primary key `(org_id, order_id, product_id)`, composite foreign keys `(org_id, order_id)` → `orders` and `(org_id, product_id)` → `products`, `quantity`, and `unit_price` for the price charged.
  It checks that each order has one date/customer set and each product has one category/price, inserts distinct rows, asserts 180 orders, 25 products, 353 order items, 1,576 units and $61,426.35, verifies every item links to its order and product, then drops `staging.sales_1nf`.
- **Deliberate copy:** `order_items.unit_price` is kept as the price charged on that sale, even though it equals `products.unit_price` for the seeded data. That is not an accidental redundancy: a later catalog price change must not rewrite what a customer was already charged. A test changes `products.unit_price` inside a rolled-back transaction and confirms historical `order_items.unit_price` stays unchanged.
- **Result:** 180 orders, 25 products, 353 order items; totals unchanged; every item links to its order and product; `staging.sales_1nf` is gone. Two transitive dependencies remain: customer details live on each order, and category lives on each product.

### 3NF — Third Normal Form

- **Rule:** the table is in 2NF and no non-key column depends on another non-key column (no transitive dependency); each fact is stored once, in the table it describes.
- **Violating columns:** in `public.orders`, `customer_name`, `customer_email` and `customer_city` describe the customer identified by `customer_email`, not the order; updating one customer would touch many order rows. In `public.products`, `product_category` depends on the category, not on the product, so it repeats on every product.
- **Migration:** `0004_3nf_sales.sql` creates `public.customers` with primary key `(org_id, customer_id)` (`bigint generated always as identity`), unique `(org_id, customer_email)`, name/email/city; and `public.categories` with primary key `(org_id, category_id)` (identity), unique `(org_id, category_name)`. It backfills customers once per email using `DISTINCT ON (org_id, customer_email) ORDER BY org_id, customer_email, order_date DESC, order_id DESC`, so the latest order decides the city. It backfills categories once per distinct category. It adds `orders.customer_id NOT NULL` with composite FK `(org_id, customer_id)` → `customers`, then drops the three customer columns from `orders`; it adds `products.category_id NOT NULL` with composite FK `(org_id, category_id)` → `categories`, then drops `product_category` from `products`. Finally it asserts customer/category counts, every row links within its org, and units/revenue still match the flat spreadsheet.
- **Maya Patel's city:** her latest order is `SO-2026-0127` on 2026-10-09 in Denver, so `public.customers` stores one Maya Patel row with `Denver`; the earlier Columbus history remains only in `staging.flat_sales`.
- **Result:** the final five tables are `customers` (40 rows), `categories` (8), `products` (25), `orders` (180), `order_items` (353). Every row carries `org_id`; every primary key, foreign key and unique constraint includes `org_id`; every column is `NOT NULL`; check constraints cover non-empty text, non-negative prices and positive quantities; natural keys are unique per company. `0005_indexes_and_constraint_hardening.sql` then adds supporting indexes on `(org_id, customer_id)`, `(org_id, order_date)`, `(org_id, category_id)` and `(org_id, product_id)`, a case-insensitive unique index on `(org_id, lower(customer_email))`, and tightens the text checks from `length(...) > 0` to `~ '[^[:space:]]'` so whitespace-only values are rejected. The final count is 22 columns, 27 constraints (5 composite PKs, 4 composite FKs, 3 UNIQUE constraints, 15 CHECKs) and 13 indexes.

### Final ER diagram

```mermaid
erDiagram
  customers ||--o{ orders : "places"
  categories ||--o{ products : "groups"
  orders ||--o{ order_items : "contains"
  products ||--o{ order_items : "sold as"

  customers {
    text org_id PK "tenant owner; part of every key"
    bigint customer_id PK "generated always as identity"
    text customer_name
    text customer_email UK "unique per org; lower(email) also unique"
    text customer_city
  }

  categories {
    text org_id PK "tenant owner; part of every key"
    bigint category_id PK "generated always as identity"
    text category_name UK "unique per org"
  }

  products {
    text org_id PK "tenant owner; part of every key"
    bigint product_id PK "generated always as identity"
    text product_name UK "unique per org"
    numeric unit_price "current catalog price (10,2)"
    bigint category_id FK "composite FK (org_id, category_id)"
  }

  orders {
    text org_id PK "tenant owner; part of every key"
    text order_id PK "natural key, e.g. SO-2026-0001"
    date order_date
    bigint customer_id FK "composite FK (org_id, customer_id)"
  }

  order_items {
    text org_id PK "tenant owner; part of every key"
    text order_id PK "part of FK to orders"
    bigint product_id PK "part of FK to products"
    integer quantity
    numeric unit_price "price charged on this sale (10,2)"
  }
```

Every PK, FK and UNIQUE above includes `org_id`; the composite FKs are `(org_id, customer_id)`, `(org_id, category_id)`, `(org_id, order_id)` and `(org_id, product_id)`, so a row cannot reference another company's row. In order: 1NF fixes the multi-valued `product_name` cell, 2NF separates order-level and product-level facts from the order line, and 3NF moves customer and category facts into their own tables, leaving the five tables in the diagram.

### Seeding another company from the demo

`seedCompanyFromDemo` (used by `npm run db:seed -- --org <orgId> [--replace]`) copies `staging.flat_sales` and all five normalized tables from `org_demo_stockroom` to the target company in one transaction. It validates the target org ID, refuses the demo company, locks on the target org with `pg_advisory_xact_lock`, refuses a non-empty target unless `--replace` is passed, deletes old target rows children-first when replacing, creates new identity IDs and maps all references through natural keys, and asserts per-table row counts plus unit/revenue totals before `COMMIT`. Running it twice with `--replace` yields the same exact copy, not duplicates.

## Practice

_To be completed._

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
