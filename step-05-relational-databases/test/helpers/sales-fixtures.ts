import { Client } from "pg";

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

/** Deletes every sales row owned by a fixture company, children first. */
export async function cleanupCompanyRows(client: Client, orgId: string): Promise<void> {
  await client.query("DELETE FROM public.order_items WHERE org_id = $1", [orgId]);
  await client.query("DELETE FROM public.orders WHERE org_id = $1", [orgId]);
  await client.query("DELETE FROM public.products WHERE org_id = $1", [orgId]);
  await client.query("DELETE FROM public.customers WHERE org_id = $1", [orgId]);
  await client.query("DELETE FROM public.categories WHERE org_id = $1", [orgId]);
  await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [orgId]);
}
