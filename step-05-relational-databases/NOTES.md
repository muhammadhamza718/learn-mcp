# Step 05 notes: Relational Databases on Neon

Live server: https://learn-mcp-step-05.mhamza77188.workers.dev/mcp
Route: On my own
Hours: in class: NA· at home: 8 · total: 8

## What I built and how to run it

In this step I connected the MCP server to Neon Postgres. I removed the Step 04 notes tools and added a sales database that is scoped to the company of the signed-in user.

The schema is built by five migrations in `db/migrations/`:

- `0001` loads the flat spreadsheet into `staging.flat_sales`.
- `0002` to `0004` normalize it into `customers`, `categories`, `products`, `orders` and `order_items`.
- `0005` adds indexes and stronger constraints.

Every sales row has `org_id`, and `org_id` is part of every primary key, unique key and foreign key. Because of that, one company cannot point to another company's rows.

I added three read-only tools:

- `describe_schema` lists the six tables with their columns, types, keys and foreign key links.
- `answer_business_question` answers one of ten fixed questions. Each question has its own parameterized SQL query, and the tool filters by the current user's `org_id`.
- `compare_designs` runs one of those questions on both the flat table and the normalized tables. It shows any row differences and the anomaly checks for unmatched flat product names, city drift and totals reconciliation.

The tools are scoped to the signed-in user's company. None of them accepts SQL from the model.

From `step-05-relational-databases/` I run:

```bash
npm install
npm run typecheck
npm test
npm run db:migrate
npm run db:seed -- --org <orgId>
npm run db:verify
npm run build
npm run deploy
```

For local work, the Neon scripts read `.env.local`. Tests read `.env.test` and use a separate Neon test branch (`step-05-test`). Deployed secrets (`BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `MCP_RESOURCE_URL`, `DATABASE_URL`) are set with `cf workers secrets update` or `cf deploy --secrets-file`.

## My decisions

- I kept `staging.flat_sales` as it is. I use it as the before version in `compare_designs`, so I did not change it during normalization. The normalized tables stay in `public`.

- I put `org_id` in every primary key, unique key and foreign key. It takes a bit more typing, but it stops rows from one company pointing to rows from another company.

- I kept `unit_price` on `order_items` on purpose. It is the price charged on that sale. If the catalog price in `products` changes later, old orders should still show the old price.

- I take a customer's city from their latest order, using `order_date DESC, order_id DESC`. In the demo data, Maya Patel ends up with Denver.

- For seeding, I copy the demo company into a signed-in company in one transaction. The seed creates fresh IDs, checks the row counts and totals, and only then commits.

- The sales tools only run fixed queries and only allow the ten named questions. Every query takes the company from the verified token and filters with `org_id = $1`. The model never writes SQL.

## Normalizing the flat spreadsheet (1NF → 2NF → 3NF)

### 1NF — one value per cell, no repeating groups

`staging.flat_sales.product_name` breaks 1NF on `SO-2026-0031`, `SO-2026-0082` and `SO-2026-0143`, where one cell contains `Desk Organizer, Pen Cup`. `0002_1nf_sales.sql` splits each combined row into two product lines. Rows go from 350 to 353; units (1,576) and revenue ($61,426.35) stay the same.

### 2NF — every non-key column depends on the whole key

In `staging.sales_1nf` (key `(org_id, order_id, product_name)`), order date and customer details depend only on the order, while category and catalog price depend only on the product. `0003_2nf_sales.sql` creates `orders`, `products` and `order_items`, then drops the intermediate table. `order_items.unit_price` is kept on purpose as the sale price.

### 3NF — no non-key column depends on another non-key column

In `orders`, customer details depended on the customer; in `products`, category depended on the category. `0004_3nf_sales.sql` creates `customers` and `categories`, links them through composite keys containing `org_id`, and removes the repeated columns. It backfills each customer's city from their latest order, so Maya Patel has one row with Denver.

`0005_indexes_and_constraint_hardening.sql` adds supporting indexes, a case-insensitive unique email index and stricter non-blank text checks.

### ER diagram

```mermaid
erDiagram
  customers ||--o{ orders : "places"
  categories ||--o{ products : "groups"
  orders ||--o{ order_items : "contains"
  products ||--o{ order_items : "sold as"

  customers {
    text org_id PK
    bigint customer_id PK
    text customer_name
    text customer_email UK
    text customer_city
  }

  categories {
    text org_id PK
    bigint category_id PK
    text category_name UK
  }

  products {
    text org_id PK
    bigint product_id PK
    text product_name UK
    numeric unit_price
    bigint category_id FK
  }

  orders {
    text org_id PK
    text order_id PK
    date order_date
    bigint customer_id FK
  }

  order_items {
    text org_id PK
    text order_id PK
    bigint product_id PK
    integer quantity
    numeric unit_price
  }
```

Every primary key, unique key and foreign key includes `org_id`. The composite foreign keys are `(org_id, customer_id)`, `(org_id, category_id)`, `(org_id, order_id)` and `(org_id, product_id)`.

## Testing and verification

- Local checks passed: `npm run typecheck`, `npm test` (99 tests), `npm run build`, and `npm run db:verify` (21 checks, 0 failed).
- Deployed Worker `learn-mcp-step-05`: `/health` and OAuth metadata return 200; unsigned or invalid-token `/mcp` requests return 401.
- Signed in from Claude and ChatGPT, seeded my signed-in company with the demo data, and tested schema explanation, business questions, city drift and anomaly comparison. Screenshots: `claude.png` with `claude-2.png`–`claude-5.png`, and `chatgpt.png` with `chatgpt-2.png`–`chatgpt-5.png`.

## Practice

Practice: 1 C, 2 A, 3 D, 4 B, 5 A, 6 C, 7 B, 8 D, 9 A, 10 C, 11 D, 12 C, 13 B, 14 B, 15 A

## Reflection

- What I learned: I connected an MCP server to a Neon Postgres database. I took a messy flat sales spreadsheet and normalized it through 1NF, 2NF and 3NF: split cells, moved order and product details into their own tables, and moved customer and category details into their own tables. I kept the sale price on the order line on purpose. I used numbered migrations, keys, constraints and indexes. Then I gave the model read-only tools with fixed, parameterized SQL, scoped to the signed-in user's company.
- What was hard, and how I got past it: Reading the work-checker skill report was hard & confusing. 
- What I will learn next on my own: Production Data Tools on Neon: Hyperdrive, Writes and Row-Level Security
