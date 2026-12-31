import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { describe, expect, inject, it } from "vitest";
import { forTenant } from "../src/db";
import { createTestAccessToken } from "./helpers/auth";
import { callTool, textOf } from "./helpers/mcp";
import { cleanupCompanyRows, withDirectClient } from "./helpers/sales-fixtures";

const directDatabaseUrl = inject("testDirectDatabaseUrl");

function withDirect(run: (client: Client) => Promise<void>): Promise<void> {
  return withDirectClient(directDatabaseUrl, run);
}

interface FixtureCompany {
  orgId: string;
  customerName: string;
  customerEmail: string;
  customerCity: string;
  categoryName: string;
  productName: string;
  orderId: string;
  quantity: number;
  unitPrice: string;
}

async function insertCompanyFixture(client: Client, fixture: FixtureCompany): Promise<void> {
  const category = await client.query<{ id: string }>(
    `INSERT INTO public.categories (org_id, category_name)
     VALUES ($1, $2)
     RETURNING category_id::text AS id`,
    [fixture.orgId, fixture.categoryName],
  );
  const customer = await client.query<{ id: string }>(
    `INSERT INTO public.customers (org_id, customer_name, customer_email, customer_city)
     VALUES ($1, $2, $3, $4)
     RETURNING customer_id::text AS id`,
    [fixture.orgId, fixture.customerName, fixture.customerEmail, fixture.customerCity],
  );
  const product = await client.query<{ id: string }>(
    `INSERT INTO public.products (org_id, product_name, category_id, unit_price)
     VALUES ($1, $2, $3, $4::numeric)
     RETURNING product_id::text AS id`,
    [fixture.orgId, fixture.productName, category.rows[0]?.id, fixture.unitPrice],
  );
  await client.query(
    `INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
     VALUES ($1, $2, DATE '2026-03-15', $3)`,
    [fixture.orgId, fixture.orderId, customer.rows[0]?.id],
  );
  await client.query(
    `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
     VALUES ($1, $2, $3, $4, $5::numeric)`,
    [fixture.orgId, fixture.orderId, product.rows[0]?.id, fixture.quantity, fixture.unitPrice],
  );
  await client.query(
    `INSERT INTO staging.flat_sales
       (org_id, order_id, order_date, customer_name, customer_email, customer_city,
        product_name, product_category, unit_price, quantity)
     VALUES ($1, $2, DATE '2026-03-15', $3, $4, $5, $6, $7, $8::numeric, $9)`,
    [
      fixture.orgId,
      fixture.orderId,
      fixture.customerName,
      fixture.customerEmail,
      fixture.customerCity,
      fixture.productName,
      fixture.categoryName,
      fixture.unitPrice,
      fixture.quantity,
    ],
  );
}

describe("Step 05 tenant-scoped sales tools", () => {
  it("retains the admin-only company member list", async () => {
    const admin = await createTestAccessToken();
    const member = await createTestAccessToken({
      activeOrgId: admin.orgId,
      membershipRole: "member",
    });

    const denied = await callTool(member.accessToken, 1, "list_company_members", {});
    expect(denied.isError).toBe(true);
    expect(textOf(denied).toLowerCase()).toContain("only company admins");
    expect(textOf(denied).toLowerCase()).toContain("member");

    const allowed = await callTool(admin.accessToken, 2, "list_company_members", {});
    expect(allowed.isError, textOf(allowed)).toBeUndefined();
    const members = (allowed.structuredContent as {
      members: Array<Record<string, unknown>>;
    }).members;
    expect(members.some((entry) => entry.userId === admin.userId && entry.role === "admin")).toBe(
      true,
    );
    for (const entry of members) {
      expect(Object.keys(entry).sort()).toEqual(["role", "userId"]);
    }
  }, 60_000);

  it("lets current members and admins use the read sales tools and denies other roles", async () => {
    const admin = await createTestAccessToken();
    const member = await createTestAccessToken({
      activeOrgId: admin.orgId,
      membershipRole: "member",
    });
    const viewer = await createTestAccessToken({
      activeOrgId: admin.orgId,
      membershipRole: "viewer",
    });

    for (const [index, token] of [admin.accessToken, member.accessToken].entries()) {
      const described = await callTool(token, 10 + index, "describe_schema", {});
      expect(described.isError, textOf(described)).toBeUndefined();

      const answered = await callTool(token, 20 + index, "answer_business_question", {
        question: "monthly_revenue",
      });
      expect(answered.isError, textOf(answered)).toBeUndefined();

      const compared = await callTool(token, 30 + index, "compare_designs", {
        question: "top_products",
      });
      expect(compared.isError, textOf(compared)).toBeUndefined();

      const listed = await callTool(token, 35 + index, "list_orders", {});
      expect(listed.isError, textOf(listed)).toBeUndefined();

      const summarized = await callTool(token, 38 + index, "get_sales_summary", {
        groupBy: "month",
      });
      expect(summarized.isError, textOf(summarized)).toBeUndefined();
    }

    for (const [index, request] of [
      { name: "describe_schema", arguments: {} },
      { name: "answer_business_question", arguments: { question: "monthly_revenue" } },
      { name: "compare_designs", arguments: { question: "top_products" } },
      { name: "list_orders", arguments: {} },
      { name: "get_sales_summary", arguments: { groupBy: "month" } },
      {
        name: "create_order",
        arguments: {
          orderId: "VIEWER-DENIED-0001",
          orderDate: "2026-03-15",
          customerEmail: "viewer@example.test",
          items: [{ productName: "Viewer Product", quantity: 1 }],
        },
      },
    ].entries()) {
      const denied = await callTool(viewer.accessToken, 40 + index, request.name, request.arguments);
      expect(denied.isError, request.name).toBe(true);
      expect(textOf(denied).toLowerCase()).toContain("current company members");
      expect(denied.structuredContent).toBeUndefined();
    }
  }, 120_000);

  it("keeps two companies' sales answers and comparisons isolated, then cleans up", async () => {
    const tokenA = await createTestAccessToken();
    const tokenB = await createTestAccessToken();
    const companyA: FixtureCompany = {
      orgId: tokenA.orgId,
      customerName: "Alice Alpha",
      customerEmail: "alice.alpha@example.test",
      customerCity: "Austin",
      categoryName: "Alpha Widgets",
      productName: "Alpha Widget",
      orderId: "SO-ALPHA-0001",
      quantity: 2,
      unitPrice: "10.00",
    };
    const companyB: FixtureCompany = {
      orgId: tokenB.orgId,
      customerName: "Bob Beta",
      customerEmail: "bob.beta@example.test",
      customerCity: "Boston",
      categoryName: "Beta Gadgets",
      productName: "Beta Gadget",
      orderId: "SO-BETA-0001",
      quantity: 3,
      unitPrice: "100.00",
    };

    try {
      await withDirect(async (client) => {
        await insertCompanyFixture(client, companyA);
        await insertCompanyFixture(client, companyB);
      });

      const expectations = [
        {
          question: "monthly_revenue",
          aRows: [
            { month: "2026-03", orders: 1, units: 2, revenue: "20.00", averageOrderValue: "20.00" },
          ],
          bRows: [
            { month: "2026-03", orders: 1, units: 3, revenue: "300.00", averageOrderValue: "300.00" },
          ],
        },
        {
          question: "top_products",
          aRows: [{ productName: "Alpha Widget", units: 2, revenue: "20.00" }],
          bRows: [{ productName: "Beta Gadget", units: 3, revenue: "300.00" }],
        },
        {
          question: "best_customers",
          aRows: [{
            customerName: "Alice Alpha",
            customerEmail: "alice.alpha@example.test",
            orders: 1,
            units: 2,
            revenue: "20.00",
          }],
          bRows: [{
            customerName: "Bob Beta",
            customerEmail: "bob.beta@example.test",
            orders: 1,
            units: 3,
            revenue: "300.00",
          }],
        },
        {
          question: "sales_by_city",
          aRows: [{ city: "Austin", orders: 1, units: 2, revenue: "20.00" }],
          bRows: [{ city: "Boston", orders: 1, units: 3, revenue: "300.00" }],
        },
        {
          question: "largest_orders",
          aRows: [{
            orderId: "SO-ALPHA-0001",
            orderDate: "2026-03-15",
            customerName: "Alice Alpha",
            units: 2,
            revenue: "20.00",
          }],
          bRows: [{
            orderId: "SO-BETA-0001",
            orderDate: "2026-03-15",
            customerName: "Bob Beta",
            units: 3,
            revenue: "300.00",
          }],
        },
      ] as const;

      const companyAFragments = [
        companyA.customerName,
        companyA.customerEmail,
        companyA.customerCity,
        companyA.productName,
        companyA.orderId,
      ];
      const companyBFragments = [
        companyB.customerName,
        companyB.customerEmail,
        companyB.customerCity,
        companyB.productName,
        companyB.orderId,
      ];

      for (const [index, entry] of expectations.entries()) {
        const resultA = await callTool(
          tokenA.accessToken,
          50 + index,
          "answer_business_question",
          { question: entry.question },
        );
        expect(resultA.isError, textOf(resultA)).toBeUndefined();
        const outputA = resultA.structuredContent as {
          question: string;
          rows: unknown[];
          rowCount: number;
        };
        expect(outputA.question).toBe(entry.question);
        expect(outputA.rows).toEqual(entry.aRows);
        expect(outputA.rowCount).toBe(entry.aRows.length);
        for (const fragment of companyBFragments) {
          expect(textOf(resultA), `${entry.question} for A`).not.toContain(fragment);
        }

        const resultB = await callTool(
          tokenB.accessToken,
          60 + index,
          "answer_business_question",
          { question: entry.question },
        );
        expect(resultB.isError, textOf(resultB)).toBeUndefined();
        const outputB = resultB.structuredContent as {
          question: string;
          rows: unknown[];
          rowCount: number;
        };
        expect(outputB.question).toBe(entry.question);
        expect(outputB.rows).toEqual(entry.bRows);
        expect(outputB.rowCount).toBe(entry.bRows.length);
        for (const fragment of companyAFragments) {
          expect(textOf(resultB), `${entry.question} for B`).not.toContain(fragment);
        }
      }

      const comparedA = await callTool(tokenA.accessToken, 70, "compare_designs", {
        question: "top_products",
      });
      expect(comparedA.isError, textOf(comparedA)).toBeUndefined();
      const outputA = comparedA.structuredContent as {
        anomalies: {
          totals: {
            flatLines: number;
            normalizedLines: number;
            flatOrders: number;
            normalizedOrders: number;
            flatUnits: number;
            normalizedUnits: number;
            flatRevenue: string;
            normalizedRevenue: string;
            reconciles: boolean;
          };
          unmatchedFlatProducts: unknown[];
          unmatchedFlatProductsTotal: number;
          cityDrift: unknown[];
          cityDriftTotal: number;
        };
      };
      expect(comparedA.structuredContent).toMatchObject({
        match: true,
        differenceCount: 0,
        flatRowCount: 1,
        normalizedRowCount: 1,
        differences: [],
      });
      expect(outputA.anomalies).toEqual({
        unmatchedFlatProducts: [],
        unmatchedFlatProductsTotal: 0,
        cityDrift: [],
        cityDriftTotal: 0,
        totals: {
          flatLines: 1,
          normalizedLines: 1,
          flatOrders: 1,
          normalizedOrders: 1,
          flatUnits: 2,
          normalizedUnits: 2,
          flatRevenue: "20.00",
          normalizedRevenue: "20.00",
          reconciles: true,
        },
      });
      expect(textOf(comparedA)).toContain("20.00");
      for (const fragment of companyBFragments) {
        expect(textOf(comparedA)).not.toContain(fragment);
        expect(JSON.stringify(comparedA.structuredContent)).not.toContain(fragment);
      }

      const comparedB = await callTool(tokenB.accessToken, 71, "compare_designs", {
        question: "top_products",
      });
      expect(comparedB.isError, textOf(comparedB)).toBeUndefined();
      const outputB = comparedB.structuredContent as {
        anomalies: {
          totals: {
            flatLines: number;
            normalizedLines: number;
            flatOrders: number;
            normalizedOrders: number;
            flatUnits: number;
            normalizedUnits: number;
            flatRevenue: string;
            normalizedRevenue: string;
            reconciles: boolean;
          };
          unmatchedFlatProducts: unknown[];
          unmatchedFlatProductsTotal: number;
          cityDrift: unknown[];
          cityDriftTotal: number;
        };
      };
      expect(comparedB.structuredContent).toMatchObject({
        match: true,
        differenceCount: 0,
        flatRowCount: 1,
        normalizedRowCount: 1,
        differences: [],
      });
      expect(outputB.anomalies).toEqual({
        unmatchedFlatProducts: [],
        unmatchedFlatProductsTotal: 0,
        cityDrift: [],
        cityDriftTotal: 0,
        totals: {
          flatLines: 1,
          normalizedLines: 1,
          flatOrders: 1,
          normalizedOrders: 1,
          flatUnits: 3,
          normalizedUnits: 3,
          flatRevenue: "300.00",
          normalizedRevenue: "300.00",
          reconciles: true,
        },
      });
      expect(textOf(comparedB)).toContain("300.00");
      for (const fragment of companyAFragments) {
        expect(textOf(comparedB)).not.toContain(fragment);
        expect(JSON.stringify(comparedB.structuredContent)).not.toContain(fragment);
      }
    } finally {
      await withDirect(async (client) => {
        await cleanupCompanyRows(client, companyA.orgId);
        await cleanupCompanyRows(client, companyB.orgId);
        const left = await client.query<{ rows: number }>(
          `SELECT (
             (SELECT count(*) FROM staging.flat_sales WHERE org_id IN ($1, $2))
             + (SELECT count(*) FROM public.customers WHERE org_id IN ($1, $2))
             + (SELECT count(*) FROM public.categories WHERE org_id IN ($1, $2))
             + (SELECT count(*) FROM public.products WHERE org_id IN ($1, $2))
             + (SELECT count(*) FROM public.orders WHERE org_id IN ($1, $2))
             + (SELECT count(*) FROM public.order_items WHERE org_id IN ($1, $2))
           )::int AS rows`,
          [companyA.orgId, companyB.orgId],
        );
        expect(left.rows[0]?.rows).toBe(0);
      });
    }
  }, 180_000);

  it("returns a successful empty result for a new company with no sales data", async () => {
    const emptyCompany = await createTestAccessToken();

    const described = await callTool(emptyCompany.accessToken, 80, "describe_schema", {});
    expect(described.isError, textOf(described)).toBeUndefined();

    const answered = await callTool(emptyCompany.accessToken, 81, "answer_business_question", {
      question: "monthly_revenue",
    });
    expect(answered.isError, textOf(answered)).toBeUndefined();
    expect(answered.structuredContent).toMatchObject({
      question: "monthly_revenue",
      rows: [],
      rowCount: 0,
    });
    expect(textOf(answered)).toContain("No sales data yet");

    const compared = await callTool(emptyCompany.accessToken, 82, "compare_designs", {
      question: "best_customers",
    });
    expect(compared.isError, textOf(compared)).toBeUndefined();
    expect(compared.structuredContent).toMatchObject({
      question: "best_customers",
      match: true,
      differenceCount: 0,
      flatRowCount: 0,
      normalizedRowCount: 0,
      differences: [],
    });
    expect(textOf(compared)).toContain("No sales data yet");
    expect(textOf(compared)).toContain("Anomalies:");
  }, 60_000);

  it("runs read-only repeatable-read tenant transactions with a 10s timeout and refuses writes", async () => {
    const probeOrg = `org_test_readonly_${crypto.randomUUID()}`;
    let writeCode: string | undefined;

    const settings = await forTenant(
      probeOrg,
      env.HYPERDRIVE.connectionString,
      async (client) => {
        const result = await client.query<{
          isolation: string;
          read_only: string;
          statement_timeout: string;
          tenant_id: string;
        }>(
          `SELECT current_setting('transaction_isolation') AS isolation,
                  current_setting('transaction_read_only') AS read_only,
                  current_setting('statement_timeout') AS statement_timeout,
                  current_setting('app.tenant_id', true) AS tenant_id`,
        );
        try {
          await client.query(
            `INSERT INTO staging.flat_sales
               (org_id, order_id, order_date, customer_name, customer_email, customer_city,
                product_name, product_category, unit_price, quantity)
             VALUES ($1, 'SO-READONLY-0001', DATE '2026-01-01', 'Read Only', 'readonly@example.test',
                     'Austin', 'Probe Product', 'Probe Category', 1.00, 1)`,
            [probeOrg],
          );
        } catch (error) {
          writeCode = (error as { code?: string }).code;
        }
        return result.rows[0];
      },
      { readOnly: true },
    );

    expect(settings).toEqual({
      isolation: "repeatable read",
      read_only: "on",
      statement_timeout: "10s",
      tenant_id: probeOrg,
    });
    expect(writeCode).toBe("25006");

    await withDirect(async (client) => {
      const left = await client.query<{ rows: number }>(
        "SELECT count(*)::int AS rows FROM staging.flat_sales WHERE org_id = $1",
        [probeOrg],
      );
      expect(left.rows[0]?.rows).toBe(0);
    });
  }, 60_000);
});
