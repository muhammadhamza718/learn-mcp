import { Client, type QueryResult, type QueryResultRow } from "pg";
import { forTenant } from "../../src/db";

export async function withDirectClient<T>(
  connectionString: string,
  run: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ connectionString });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Runs a read-only query as the connector role with a transaction-local tenant. */
export async function queryAsTenant<T extends QueryResultRow>(
  connectionString: string,
  orgId: string,
  text: string,
  params: unknown[] = [],
): Promise<QueryResult<T>> {
  return forTenant(
    orgId,
    connectionString,
    (client) => client.query<T>(text, params),
    { readOnly: true },
  );
}

/** Sets the transaction-local tenant context inside an existing transaction. */
export async function setTransactionTenant(client: Client, orgId: string): Promise<void> {
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
}

/** Deletes every sales row owned by a fixture company, children first. */
export async function cleanupCompanyRows(client: Client, orgId: string): Promise<void> {
  await client.query("DELETE FROM public.order_items WHERE org_id = $1", [orgId]);
  await client.query("DELETE FROM public.orders WHERE org_id = $1", [orgId]);
  await client.query("DELETE FROM public.products WHERE org_id = $1", [orgId]);
  await client.query("DELETE FROM public.customers WHERE org_id = $1", [orgId]);
  await client.query("DELETE FROM public.categories WHERE org_id = $1", [orgId]);
  await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [orgId]);
}
