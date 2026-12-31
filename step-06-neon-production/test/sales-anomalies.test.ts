import type { Client } from "pg";
import { describe, expect, inject, it } from "vitest";
import { createTestAccessToken } from "./helpers/auth";
import { callTool, textOf } from "./helpers/mcp";
import { cleanupCompanyRows, withDirectClient } from "./helpers/sales-fixtures";

const directDatabaseUrl = inject("testDirectDatabaseUrl");

interface DriftFixture {
  customerName: string;
  customerEmail: string;
  currentCity: string;
  flatCities: string[];
}

async function insertDriftFixture(
  client: Client,
  orgId: string,
  fixtures: DriftFixture[],
): Promise<void> {
  const customerNames: string[] = [];
  const customerEmails: string[] = [];
  const currentCities: string[] = [];
  const flatOrderIds: string[] = [];
  const flatNames: string[] = [];
  const flatEmails: string[] = [];
  const flatCities: string[] = [];
  const orderIds: string[] = [];
  const orderEmails: string[] = [];

  let orderSequence = 0;
  for (const fixture of fixtures) {
    customerNames.push(fixture.customerName);
    customerEmails.push(fixture.customerEmail);
    currentCities.push(fixture.currentCity);
    for (const flatCity of fixture.flatCities) {
      orderSequence += 1;
      const orderId = `SO-DRIFT-${String(orderSequence).padStart(4, "0")}`;
      orderIds.push(orderId);
      orderEmails.push(fixture.customerEmail);
      flatOrderIds.push(orderId);
      flatNames.push(fixture.customerName);
      flatEmails.push(fixture.customerEmail);
      flatCities.push(flatCity);
    }
  }

  await client.query(
    `INSERT INTO public.customers (org_id, customer_name, customer_email, customer_city)
     SELECT $1, name, email, city
     FROM unnest($2::text[], $3::text[], $4::text[]) AS c(name, email, city)`,
    [orgId, customerNames, customerEmails, currentCities],
  );
  const category = await client.query<{ id: string }>(
    `INSERT INTO public.categories (org_id, category_name)
     VALUES ($1, 'Drift Category')
     RETURNING category_id::text AS id`,
    [orgId],
  );
  const product = await client.query<{ id: string }>(
    `INSERT INTO public.products (org_id, product_name, category_id, unit_price)
     VALUES ($1, 'Drift Widget', $2, 10.00)
     RETURNING product_id::text AS id`,
    [orgId, category.rows[0]?.id],
  );
  await client.query(
    `INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
     SELECT $1, o.order_id, DATE '2026-01-05', c.customer_id
     FROM unnest($2::text[], $3::text[]) AS o(order_id, customer_email)
     JOIN public.customers c
       ON c.org_id = $1 AND c.customer_email = o.customer_email`,
    [orgId, orderIds, orderEmails],
  );
  await client.query(
    `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, order_id, $2, 1, 10.00
     FROM public.orders
     WHERE org_id = $1`,
    [orgId, product.rows[0]?.id],
  );
  await client.query(
    `INSERT INTO staging.flat_sales
       (org_id, order_id, order_date, customer_name, customer_email, customer_city,
        product_name, product_category, unit_price, quantity)
     SELECT $1, f.order_id, DATE '2026-01-05', f.customer_name, f.customer_email,
            f.customer_city, 'Drift Widget', 'Drift Category', 10.00, 1
     FROM unnest($2::text[], $3::text[], $4::text[], $5::text[])
       AS f(order_id, customer_name, customer_email, customer_city)`,
    [orgId, flatOrderIds, flatNames, flatEmails, flatCities],
  );
}

interface DriftOutput {
  anomalies: {
    cityDrift: Array<{
      customerName: string;
      customerEmail: string;
      currentCity: string;
      flatCityCount: number;
      flatCities: Array<{ city: string; orders: number }>;
    }>;
    cityDriftTotal: number;
    unmatchedFlatProducts: unknown[];
  };
}

describe("Step 05 compare_designs anomaly bounds", () => {
  it("caps city drift per customer and reports complete bounded city histories", async () => {
    const token = await createTestAccessToken();
    const longHistoryCities = Array.from(
      { length: 12 },
      (_, index) => `City ${String(index + 1).padStart(2, "0")}`,
    );
    const fixtures: DriftFixture[] = [
      {
        customerName: "Dana Drift",
        customerEmail: "drift00@example.test",
        currentCity: "Denver",
        flatCities: longHistoryCities,
      },
      ...Array.from({ length: 51 }, (_, index) => {
        const label = String(index + 1).padStart(2, "0");
        return {
          customerName: `Drifting Customer ${label}`,
          customerEmail: `drift${label}@example.test`,
          currentCity: "Current City",
          flatCities: ["Old City A", "Old City B"],
        };
      }),
      {
        customerName: "Steady Sam",
        customerEmail: "steady@example.test",
        currentCity: "Austin",
        flatCities: ["Austin"],
      },
    ];

    try {
      await withDirectClient(directDatabaseUrl, async (client) => {
        await insertDriftFixture(client, token.orgId, fixtures);
      });

      const result = await callTool(token.accessToken, 1, "compare_designs", {
        question: "repeat_customer_rate",
      });
      expect(result.isError, textOf(result)).toBeUndefined();
      const output = result.structuredContent as DriftOutput;

      expect(output.anomalies.cityDriftTotal).toBe(52);
      expect(output.anomalies.cityDrift).toHaveLength(50);
      expect(output.anomalies.unmatchedFlatProducts).toEqual([]);
      expect(output.anomalies.cityDrift[0]).toEqual({
        customerName: "Dana Drift",
        customerEmail: "drift00@example.test",
        currentCity: "Denver",
        flatCityCount: 12,
        flatCities: longHistoryCities.slice(0, 10).map((city) => ({ city, orders: 1 })),
      });
      expect(output.anomalies.cityDrift[1]).toEqual({
        customerName: "Drifting Customer 01",
        customerEmail: "drift01@example.test",
        currentCity: "Current City",
        flatCityCount: 2,
        flatCities: [
          { city: "Old City A", orders: 1 },
          { city: "Old City B", orders: 1 },
        ],
      });
      expect(output.anomalies.cityDrift.at(-1)?.customerEmail).toBe("drift49@example.test");
      const returnedEmails = output.anomalies.cityDrift.map((customer) => customer.customerEmail);
      expect(returnedEmails).not.toContain("drift50@example.test");
      expect(returnedEmails).not.toContain("drift51@example.test");
      expect(returnedEmails).not.toContain("steady@example.test");

      const text = textOf(result);
      expect(text).toContain("52 total, showing 50");
      expect(text).toContain("Dana Drift");
      expect(text).toContain("showing 10 of 12 flat cities");
      expect(text).not.toContain("drift50@example.test");
      expect(text).not.toContain("Steady Sam");
    } finally {
      await withDirectClient(directDatabaseUrl, async (client) => {
        await cleanupCompanyRows(client, token.orgId);
      });
    }
  }, 180_000);

  it("reports unmatched flat products truthfully without parsing comma-containing names", async () => {
    const token = await createTestAccessToken();

    try {
      await withDirectClient(directDatabaseUrl, async (client) => {
        const category = await client.query<{ id: string }>(
          `INSERT INTO public.categories (org_id, category_name)
           VALUES ($1, 'Semantic Category')
           RETURNING category_id::text AS id`,
          [token.orgId],
        );
        const customer = await client.query<{ id: string }>(
          `INSERT INTO public.customers (org_id, customer_name, customer_email, customer_city)
           VALUES ($1, 'Semantic Tester', 'semantic@example.test', 'Austin')
           RETURNING customer_id::text AS id`,
          [token.orgId],
        );
        const productIds = new Map<string, string>();
        for (const [name, price] of [
          ["Mug, Large", "12.00"],
          ["Bundle, Existing", "15.00"],
          ["Desk Organizer", "18.00"],
          ["Pen Cup", "18.00"],
        ] as const) {
          const product = await client.query<{ id: string }>(
            `INSERT INTO public.products (org_id, product_name, category_id, unit_price)
             VALUES ($1, $2, $3, $4::numeric)
             RETURNING product_id::text AS id`,
            [token.orgId, name, category.rows[0]?.id, price],
          );
          productIds.set(name, product.rows[0]!.id);
        }

        const orders = [
          { orderId: "SO-SEM-0001", productName: "Mug, Large", quantity: 1, unitPrice: "12.00" },
          { orderId: "SO-SEM-0002", productName: "Bundle, Existing", quantity: 1, unitPrice: "15.00" },
        ];
        for (const order of orders) {
          await client.query(
            `INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
             VALUES ($1, $2, DATE '2026-02-01', $3)`,
            [token.orgId, order.orderId, customer.rows[0]?.id],
          );
          await client.query(
            `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
             VALUES ($1, $2, $3, $4, $5::numeric)`,
            [
              token.orgId,
              order.orderId,
              productIds.get(order.productName),
              order.quantity,
              order.unitPrice,
            ],
          );
        }
        // The combined cell exists as one flat value, while the normalized
        // design stores its two component products on the same order.
        await client.query(
          `INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
           VALUES ($1, 'SO-SEM-0003', DATE '2026-02-02', $2)`,
          [token.orgId, customer.rows[0]?.id],
        );
        for (const productName of ["Desk Organizer", "Pen Cup"]) {
          await client.query(
            `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
             VALUES ($1, 'SO-SEM-0003', $2, 1, 18.00)`,
            [token.orgId, productIds.get(productName)],
          );
        }
        await client.query(
          `INSERT INTO staging.flat_sales
             (org_id, order_id, order_date, customer_name, customer_email, customer_city,
              product_name, product_category, unit_price, quantity)
           VALUES
             ($1, 'SO-SEM-0001', DATE '2026-02-01', 'Semantic Tester', 'semantic@example.test',
              'Austin', 'Mug, Large', 'Semantic Category', 12.00, 1),
             ($1, 'SO-SEM-0002', DATE '2026-02-01', 'Semantic Tester', 'semantic@example.test',
              'Austin', 'Bundle, Existing', 'Semantic Category', 15.00, 1),
             ($1, 'SO-SEM-0003', DATE '2026-02-02', 'Semantic Tester', 'semantic@example.test',
              'Austin', 'Desk Organizer, Pen Cup', 'Semantic Category', 18.00, 2)`,
          [token.orgId],
        );
      });

      const result = await callTool(token.accessToken, 2, "compare_designs", {
        question: "top_products",
      });
      expect(result.isError, textOf(result)).toBeUndefined();
      const output = result.structuredContent as {
        anomalies: {
          unmatchedFlatProducts: Array<{
            productName: string;
            orders: number;
            units: number;
            revenue: string;
          }>;
          unmatchedFlatProductsTotal: number;
        };
      };

      expect(output.anomalies.unmatchedFlatProductsTotal).toBe(1);
      expect(output.anomalies.unmatchedFlatProducts).toEqual([{
        productName: "Desk Organizer, Pen Cup",
        orders: 1,
        units: 2,
        revenue: "36.00",
      }]);
      const text = textOf(result);
      expect(text).toContain("unmatched flat products: 1 (Desk Organizer, Pen Cup");
      expect(text).not.toContain("combined-cell products");
    } finally {
      await withDirectClient(directDatabaseUrl, async (client) => {
        await cleanupCompanyRows(client, token.orgId);
      });
    }
  }, 180_000);
});
