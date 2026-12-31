https://learn-mcp-step-06.mhamza77188.workers.dev/mcp
Route: On my own
Hours: in class NA | at home 8 | total 8

# Step 06 Notes

## What I built

- Added row-level security to all six business tables, with a policy that only matches rows where `org_id = current_setting('app.tenant_id', true)`. RLS is enabled and forced, so even the table owner follows it.
- Added `forTenant()` in `src/db.ts`. It opens a transaction, sets `app.tenant_id` for that transaction only, runs the queries, then commits. Pooled connections do not keep the company from one request to the next.
- Updated all six business tools to use `forTenant()`.
- Closed the other gaps: revoked TRUNCATE from the roles (RLS does not cover TRUNCATE), and made sure the connector role cannot reach `SECURITY DEFINER` functions or unsafe views.
- Updated the seed script and test helpers to set the tenant the same way.

## Planted bugs and which check caught them

- **Bug 1: policy changed to `WITH CHECK (true)`**  
  Caught by the **data matrix test**. A cross-company insert succeeded when it should have failed.

- **Bug 2: `list_orders` running outside `forTenant()`**  
  Caught by the **data matrix test**. With no company set, the tool returned zero rows instead of company A's orders.

- **Bug 3: missing `org_id` in the query's `WHERE` clause**  
  The **data matrix test did not catch this**, because RLS still hid the other company's rows when the connector ran it. The **query-shape check caught it**: the owner role (which bypasses RLS) saw both companies' rows, while the connector saw only one company's rows.

Practice: 1 C, 2 C, 3 D, 4 A, 5 D, 6 C, 7 C, 8 C, 9 B, 10 B, 11 A, 12 D, 13 A, 14 B, 15 C

## Reflection

**What I learned:** RLS keeps each company's rows separate in the database itself. Setting the company for one transaction only is important so a pooled connection does not leak it to the next request.

**What was hard and how I got past it:** It was confusing at first which test would catch which planted bug, so I checked the results step by step to see the difference between the data matrix and the query check. Sign-in also broke after deploying because the auth URL still pointed to an old tunnel address. I updated it to my Worker URL, removed the unused route, redeployed, and reconnected Claude.

**What I will learn next on my own:** How Hyperdrive query caching works with the per-transaction company setting, and how to make these queries faster with indexes.
