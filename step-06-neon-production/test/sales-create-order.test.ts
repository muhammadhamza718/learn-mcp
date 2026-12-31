import type { Client } from "pg";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import { z } from "zod";
import { createTestAccessToken } from "./helpers/auth";
import { callTool, textOf } from "./helpers/mcp";
import { cleanupCompanyRows, withDirectClient } from "./helpers/sales-fixtures";

const directDatabaseUrl = inject("testDirectDatabaseUrl");
const MONEY = /^\d+\.\d{2}$/u;

const createOrderOutputSchema = z.object({
  orderId: z.string(),
  orderDate: z.string(),
  customerName: z.string(),
  customerEmail: z.string(),
  items: z.array(z.object({
    productName: z.string(),
    quantity: z.number().int().positive(),
    unitPrice: z.string().regex(MONEY),
    lineTotal: z.string().regex(MONEY),
  })),
  totalUnits: z.number().int().positive(),
  totalAmount: z.string().regex(MONEY),
});
type CreateOrderOutput = z.infer<typeof createOrderOutputSchema>;

const listOrdersOutputSchema = z.object({
  orders: z.array(z.object({
    orderId: z.string(),
    orderDate: z.string(),
    customerName: z.string(),
    customerEmail: z.string(),
    units: z.number().int().nonnegative(),
    revenue: z.string().regex(MONEY),
    lineCount: z.number().int().nonnegative(),
  })),
});
const monthlySummaryOutputSchema = z.object({
  groupBy: z.literal("month"),
  rows: z.array(z.object({
    month: z.string(),
    orders: z.number().int().nonnegative(),
    units: z.number().int().nonnegative(),
    revenue: z.string().regex(MONEY),
    averageOrderValue: z.string().regex(MONEY),
  })),
  totals: z.object({
    orders: z.number().int().nonnegative(),
    units: z.number().int().nonnegative(),
    revenue: z.string().regex(MONEY),
  }),
});

function withDirect(run: (client: Client) => Promise<void>): Promise<void> {
  return withDirectClient(directDatabaseUrl, run);
}

async function insertCategory(client: Client, orgId: string, name: string): Promise<string> {
  const result = await client.query<{ id: string }>(
    `INSERT INTO public.categories (org_id, category_name)
     VALUES ($1, $2)
     RETURNING category_id::text AS id`,
    [orgId, name],
  );
  return result.rows[0]!.id;
}

async function insertCustomer(
  client: Client,
  orgId: string,
  name: string,
  email: string,
  city: string,
): Promise<string> {
  const result = await client.query<{ id: string }>(
    `INSERT INTO public.customers (org_id, customer_name, customer_email, customer_city)
     VALUES ($1, $2, $3, $4)
     RETURNING customer_id::text AS id`,
    [orgId, name, email, city],
  );
  return result.rows[0]!.id;
}

async function insertProduct(
  client: Client,
  orgId: string,
  categoryId: string,
  name: string,
  unitPrice: string,
): Promise<string> {
  const result = await client.query<{ id: string }>(
    `INSERT INTO public.products (org_id, product_name, category_id, unit_price)
     VALUES ($1, $2, $3::bigint, $4::numeric)
     RETURNING product_id::text AS id`,
    [orgId, name, categoryId, unitPrice],
  );
  return result.rows[0]!.id;
}

async function countOrders(client: Client, orgId: string): Promise<number> {
  const result = await client.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM public.orders WHERE org_id = $1",
    [orgId],
  );
  return result.rows[0]!.count;
}

function parseCreated(result: Awaited<ReturnType<typeof callTool>>): {
  output: CreateOrderOutput;
  text: string;
} {
  expect(result.isError, textOf(result)).toBeUndefined();
  return {
    output: createOrderOutputSchema.parse(result.structuredContent),
    text: textOf(result),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("create_order", () => {
  it("creates an order transactionally, preserves catalog price snapshots and appears in reports", async () => {
    const admin = await createTestAccessToken();
    const member = await createTestAccessToken({
      activeOrgId: admin.orgId,
      membershipRole: "member",
    });

    try {
      await withDirect(async (client) => {
        const categoryId = await insertCategory(client, admin.orgId, "Order Test Category");
        await insertCustomer(
          client,
          admin.orgId,
          "Alice Anderson",
          "alice.orders@example.test",
          "Austin",
        );
        await insertProduct(client, admin.orgId, categoryId, "Blue Widget", "10.00");
        await insertProduct(client, admin.orgId, categoryId, "Red Gadget", "2.50");
      });

      const first = await callTool(member.accessToken, 1, "create_order", {
        orderId: "SO-2026-0901",
        orderDate: "2026-03-15",
        customerEmail: "  ALICE.ORDERS@EXAMPLE.TEST  ",
        items: [
          { productName: "blue widget", quantity: 3 },
          { productName: "Red Gadget", quantity: 2 },
        ],
      });
      const firstCreated = parseCreated(first);
      expect(firstCreated.output).toEqual({
        orderId: "SO-2026-0901",
        orderDate: "2026-03-15",
        customerName: "Alice Anderson",
        customerEmail: "alice.orders@example.test",
        items: [
          {
            productName: "Blue Widget",
            quantity: 3,
            unitPrice: "10.00",
            lineTotal: "30.00",
          },
          {
            productName: "Red Gadget",
            quantity: 2,
            unitPrice: "2.50",
            lineTotal: "5.00",
          },
        ],
        totalUnits: 5,
        totalAmount: "35.00",
      });
      expect(firstCreated.text).toContain("Created order SO-2026-0901");
      expect(firstCreated.text).toContain("copied from the product catalog");

      await withDirect(async (client) => {
        const order = await client.query<{
          order_date: string;
          customer_email: string;
          customer_id: string;
        }>(
          `SELECT o.order_date::text AS order_date,
                  c.customer_email,
                  o.customer_id::text AS customer_id
           FROM public.orders o
           JOIN public.customers c
             ON c.org_id = o.org_id AND c.customer_id = o.customer_id
           WHERE o.org_id = $1 AND o.order_id = $2`,
          [admin.orgId, "SO-2026-0901"],
        );
        expect(order.rows[0]).toEqual({
          order_date: "2026-03-15",
          customer_email: "alice.orders@example.test",
          customer_id: expect.any(String),
        });

        const lines = await client.query<{
          product_name: string;
          quantity: number;
          unit_price: string;
        }>(
          `SELECT p.product_name, oi.quantity, oi.unit_price::text AS unit_price
           FROM public.order_items oi
           JOIN public.products p
             ON p.org_id = oi.org_id AND p.product_id = oi.product_id
           WHERE oi.org_id = $1 AND oi.order_id = $2
           ORDER BY p.product_name`,
          [admin.orgId, "SO-2026-0901"],
        );
        expect(lines.rows).toEqual([
          { product_name: "Blue Widget", quantity: 3, unit_price: "10.00" },
          { product_name: "Red Gadget", quantity: 2, unit_price: "2.50" },
        ]);
      });

      const listed = await callTool(member.accessToken, 2, "list_orders", {
        customer: "ALICE.ORDERS@EXAMPLE.TEST",
      });
      expect(listed.isError, textOf(listed)).toBeUndefined();
      const listedOutput = listOrdersOutputSchema.parse(listed.structuredContent);
      expect(listedOutput.orders).toEqual([
        {
          orderId: "SO-2026-0901",
          orderDate: "2026-03-15",
          customerName: "Alice Anderson",
          customerEmail: "alice.orders@example.test",
          units: 5,
          revenue: "35.00",
          lineCount: 2,
        },
      ]);

      const summary = await callTool(member.accessToken, 3, "get_sales_summary", {
        groupBy: "month",
      });
      expect(summary.isError, textOf(summary)).toBeUndefined();
      const summaryOutput = monthlySummaryOutputSchema.parse(summary.structuredContent);
      expect(summaryOutput.rows).toEqual([
        {
          month: "2026-03",
          orders: 1,
          units: 5,
          revenue: "35.00",
          averageOrderValue: "35.00",
        },
      ]);
      expect(summaryOutput.totals).toEqual({ orders: 1, units: 5, revenue: "35.00" });

      await withDirect(async (client) => {
        await client.query(
          `UPDATE public.products
           SET unit_price = '12.50'
           WHERE org_id = $1 AND product_name = 'Blue Widget'`,
          [admin.orgId],
        );
      });

      const second = await callTool(admin.accessToken, 4, "create_order", {
        orderId: "SO-2026-0902",
        orderDate: "2026-03-16",
        customerEmail: "alice.orders@example.test",
        items: [{ productName: "Blue Widget", quantity: 2 }],
      });
      const secondCreated = parseCreated(second);
      expect(secondCreated.output).toEqual({
        orderId: "SO-2026-0902",
        orderDate: "2026-03-16",
        customerName: "Alice Anderson",
        customerEmail: "alice.orders@example.test",
        items: [
          {
            productName: "Blue Widget",
            quantity: 2,
            unitPrice: "12.50",
            lineTotal: "25.00",
          },
        ],
        totalUnits: 2,
        totalAmount: "25.00",
      });

      await withDirect(async (client) => {
        const oldPrice = await client.query<{ unit_price: string }>(
          `SELECT oi.unit_price::text AS unit_price
           FROM public.order_items oi
           JOIN public.products p
             ON p.org_id = oi.org_id AND p.product_id = oi.product_id
           WHERE oi.org_id = $1
             AND oi.order_id = 'SO-2026-0901'
             AND p.product_name = 'Blue Widget'`,
          [admin.orgId],
        );
        expect(oldPrice.rows[0]?.unit_price).toBe("10.00");
      });
    } finally {
      await withDirect((client) => cleanupCompanyRows(client, admin.orgId));
    }
  }, 120_000);

  it("rejects invalid input and business-rule violations without writing any rows", async () => {
    const token = await createTestAccessToken();
    const base = {
      orderId: "VALID-0001",
      orderDate: "2026-03-15",
      customerEmail: "validation@example.test",
      items: [{ productName: "Blue Widget", quantity: 1 }],
    };

    try {
      await withDirect(async (client) => {
        const categoryId = await insertCategory(client, token.orgId, "Validation Category");
        await insertCustomer(
          client,
          token.orgId,
          "Validation Customer",
          "validation@example.test",
          "Austin",
        );
        await insertProduct(client, token.orgId, categoryId, "Blue Widget", "10.00");
        await insertProduct(client, token.orgId, categoryId, "Ambiguous Name", "3.00");
        await insertProduct(client, token.orgId, categoryId, "ambiguous name", "4.00");
      });

      const cases: Array<{
        name: string;
        args: Record<string, unknown>;
        hints: string[];
      }> = [
        {
          name: "missing orderId",
          args: { orderDate: base.orderDate, customerEmail: base.customerEmail, items: base.items },
          hints: ["orderid"],
        },
        {
          name: "orderId with whitespace",
          args: { ...base, orderId: "BAD ORDER" },
          hints: ["orderid"],
        },
        {
          name: "oversized orderId",
          args: { ...base, orderId: `O${"1".repeat(64)}` },
          hints: ["orderid"],
        },
        {
          name: "year-zero orderDate",
          args: { ...base, orderDate: "0000-01-01" },
          hints: ["orderdate", "0001"],
        },
        {
          name: "invalid calendar orderDate",
          args: { ...base, orderDate: "2026-02-30" },
          hints: ["orderdate"],
        },
        {
          name: "invalid customerEmail",
          args: { ...base, customerEmail: "not-an-email" },
          hints: ["customeremail"],
        },
        {
          name: "empty items",
          args: { ...base, items: [] },
          hints: ["items"],
        },
        {
          name: "too many items",
          args: {
            ...base,
            items: Array.from({ length: 51 }, () => ({
              productName: "Blue Widget",
              quantity: 1,
            })),
          },
          hints: ["items"],
        },
        {
          name: "zero quantity",
          args: { ...base, items: [{ productName: "Blue Widget", quantity: 0 }] },
          hints: ["quantity"],
        },
        {
          name: "fractional quantity",
          args: { ...base, items: [{ productName: "Blue Widget", quantity: 1.5 }] },
          hints: ["quantity"],
        },
        {
          name: "oversized quantity",
          args: { ...base, items: [{ productName: "Blue Widget", quantity: 10_001 }] },
          hints: ["quantity"],
        },
        {
          name: "blank productName",
          args: { ...base, items: [{ productName: "   ", quantity: 1 }] },
          hints: ["productname"],
        },
        {
          name: "client-supplied item price",
          args: {
            ...base,
            items: [{ productName: "Blue Widget", quantity: 1, unitPrice: "0.01" }],
          },
          hints: ["unitprice"],
        },
        {
          name: "client-supplied company ID",
          args: { ...base, orgId: "org_attacker" },
          hints: ["orgid"],
        },
        {
          name: "unknown customer",
          args: { ...base, customerEmail: "nobody@example.test" },
          hints: ["no customer"],
        },
        {
          name: "missing products",
          args: {
            ...base,
            items: [
              { productName: "Blue Widget", quantity: 1 },
              { productName: "Missing Alpha", quantity: 1 },
              { productName: "Missing Beta", quantity: 1 },
            ],
          },
          hints: ["no product", "missing alpha", "missing beta"],
        },
        {
          name: "duplicate product through case variants",
          args: {
            ...base,
            items: [
              { productName: "Blue Widget", quantity: 1 },
              { productName: "blue widget", quantity: 2 },
            ],
          },
          hints: ["more than once"],
        },
        {
          name: "ambiguous product name",
          args: {
            ...base,
            items: [{ productName: "AMBIGUOUS NAME", quantity: 1 }],
          },
          hints: ["more than one", '"ambiguous name"', '"Ambiguous Name"'],
        },
      ];

      for (const [index, testCase] of cases.entries()) {
        const result = await callTool(
          token.accessToken,
          100 + index,
          "create_order",
          testCase.args,
        );
        expect(result.isError, testCase.name).toBe(true);
        expect(result.structuredContent, testCase.name).toBeUndefined();
        const message = textOf(result);
        for (const hint of testCase.hints) {
          expect(message.toLowerCase(), `${testCase.name}: ${message}`).toContain(
            hint.toLowerCase(),
          );
        }
      }

      await withDirect(async (client) => {
        expect(await countOrders(client, token.orgId)).toBe(0);
        const items = await client.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM public.order_items WHERE org_id = $1",
          [token.orgId],
        );
        expect(items.rows[0]?.count).toBe(0);
      });
    } finally {
      await withDirect((client) => cleanupCompanyRows(client, token.orgId));
    }
  }, 120_000);

  it("isolates companies, resolves their own records and allows the same order ID across companies", async () => {
    const tokenA = await createTestAccessToken();
    const tokenB = await createTestAccessToken();

    try {
      await withDirect(async (client) => {
        const categoryA = await insertCategory(client, tokenA.orgId, "Category A");
        await insertCustomer(
          client,
          tokenA.orgId,
          "Alice Alpha",
          "shared@example.test",
          "Austin",
        );
        await insertProduct(client, tokenA.orgId, categoryA, "Shared Widget", "10.00");

        const categoryB = await insertCategory(client, tokenB.orgId, "Category B");
        await insertCustomer(
          client,
          tokenB.orgId,
          "Bob Beta",
          "shared@example.test",
          "Boston",
        );
        await insertProduct(client, tokenB.orgId, categoryB, "Shared Widget", "7.00");
        await insertProduct(client, tokenB.orgId, categoryB, "B Only Product", "3.00");
      });

      const createdA = await callTool(tokenA.accessToken, 1, "create_order", {
        orderId: "SHARED-ORDER-001",
        orderDate: "2026-04-01",
        customerEmail: " SHARED@EXAMPLE.TEST ",
        items: [{ productName: "shared widget", quantity: 2 }],
      });
      expect(parseCreated(createdA).output).toEqual({
        orderId: "SHARED-ORDER-001",
        orderDate: "2026-04-01",
        customerName: "Alice Alpha",
        customerEmail: "shared@example.test",
        items: [
          {
            productName: "Shared Widget",
            quantity: 2,
            unitPrice: "10.00",
            lineTotal: "20.00",
          },
        ],
        totalUnits: 2,
        totalAmount: "20.00",
      });

      const createdB = await callTool(tokenB.accessToken, 2, "create_order", {
        orderId: "SHARED-ORDER-001",
        orderDate: "2026-04-02",
        customerEmail: "shared@example.test",
        items: [{ productName: "Shared Widget", quantity: 3 }],
      });
      expect(parseCreated(createdB).output).toEqual({
        orderId: "SHARED-ORDER-001",
        orderDate: "2026-04-02",
        customerName: "Bob Beta",
        customerEmail: "shared@example.test",
        items: [
          {
            productName: "Shared Widget",
            quantity: 3,
            unitPrice: "7.00",
            lineTotal: "21.00",
          },
        ],
        totalUnits: 3,
        totalAmount: "21.00",
      });

      const duplicateA = await callTool(tokenA.accessToken, 3, "create_order", {
        orderId: "SHARED-ORDER-001",
        orderDate: "2026-04-03",
        customerEmail: "shared@example.test",
        items: [{ productName: "Shared Widget", quantity: 5 }],
      });
      expect(duplicateA.isError).toBe(true);
      expect(duplicateA.structuredContent).toBeUndefined();
      expect(textOf(duplicateA)).toContain("already exists");

      const otherCustomer = await callTool(tokenA.accessToken, 4, "create_order", {
        orderId: "A-CROSS-CUSTOMER-001",
        orderDate: "2026-04-03",
        customerEmail: "b.only@example.test",
        items: [{ productName: "Shared Widget", quantity: 1 }],
      });
      expect(otherCustomer.isError).toBe(true);
      expect(textOf(otherCustomer).toLowerCase()).toContain("no customer");

      const otherProduct = await callTool(tokenA.accessToken, 5, "create_order", {
        orderId: "A-CROSS-PRODUCT-001",
        orderDate: "2026-04-03",
        customerEmail: "shared@example.test",
        items: [{ productName: "B Only Product", quantity: 1 }],
      });
      expect(otherProduct.isError).toBe(true);
      expect(textOf(otherProduct).toLowerCase()).toContain("no product");

      await withDirect(async (client) => {
        for (const [label, orgId, expected] of [
          ["A", tokenA.orgId, { quantity: 2, price: "10.00", date: "2026-04-01" }],
          ["B", tokenB.orgId, { quantity: 3, price: "7.00", date: "2026-04-02" }],
        ] as const) {
          expect(await countOrders(client, orgId), label).toBe(1);
          const line = await client.query<{
            quantity: number;
            unit_price: string;
            order_date: string;
          }>(
            `SELECT oi.quantity, oi.unit_price::text AS unit_price, o.order_date::text AS order_date
             FROM public.orders o
             JOIN public.order_items oi
               ON oi.org_id = o.org_id AND oi.order_id = o.order_id
             WHERE o.org_id = $1 AND o.order_id = 'SHARED-ORDER-001'`,
            [orgId],
          );
          expect(line.rows[0], label).toEqual({
            quantity: expected.quantity,
            unit_price: expected.price,
            order_date: expected.date,
          });
        }
      });
    } finally {
      await withDirect(async (client) => {
        await cleanupCompanyRows(client, tokenA.orgId);
        await cleanupCompanyRows(client, tokenB.orgId);
      });
    }
  }, 120_000);

  it("rolls back the order header when an order item insert fails", async () => {
    const token = await createTestAccessToken();
    const suffix = crypto.randomUUID().replaceAll("-", "");
    const functionName = `test_fail_order_item_${suffix}`;
    const triggerName = `test_fail_order_item_${suffix}`;
    const orgLiteral = token.orgId.replaceAll("'", "''");
    const logged: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });

    try {
      await withDirect(async (client) => {
        const categoryId = await insertCategory(client, token.orgId, "Rollback Category");
        await insertCustomer(
          client,
          token.orgId,
          "Rollback Customer",
          "rollback@example.test",
          "Austin",
        );
        await insertProduct(client, token.orgId, categoryId, "Rollback Widget", "9.00");
        await client.query(
          `CREATE FUNCTION public.${functionName}() RETURNS trigger
           LANGUAGE plpgsql AS $body$
           BEGIN
             RAISE EXCEPTION 'forced order item failure';
           END;
           $body$`,
        );
        await client.query(
          `CREATE TRIGGER ${triggerName}
           BEFORE INSERT ON public.order_items
           FOR EACH ROW
           WHEN (NEW.org_id = '${orgLiteral}')
           EXECUTE FUNCTION public.${functionName}()`,
        );
      });

      const result = await callTool(token.accessToken, 1, "create_order", {
        orderId: "ROLLBACK-ORDER-001",
        orderDate: "2026-05-01",
        customerEmail: "rollback@example.test",
        items: [{ productName: "Rollback Widget", quantity: 4 }],
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      const message = textOf(result);
      expect(message).toContain("Reference ID:");
      expect(message).not.toContain("forced order item failure");
      expect(message).not.toContain("rollback@example.test");

      const referenceId = /Reference ID: ([0-9a-f-]+)\./u.exec(message)?.[1];
      expect(referenceId).toBeDefined();
      expect(spy).toHaveBeenCalled();
      expect(logged).toHaveLength(1);
      expect(logged[0]).not.toContain("forced order item failure");
      expect(logged[0]).not.toContain("rollback@example.test");
      expect(logged[0]).not.toContain("Rollback Widget");
      const parsedLog = JSON.parse(logged[0]!) as Record<string, unknown>;
      expect(parsedLog).toMatchObject({
        event: "sales_tool_error",
        tool: "create_order",
        operation: "create_order",
        errorName: "error",
        sqlState: "P0001",
        referenceId,
      });

      await withDirect(async (client) => {
        expect(await countOrders(client, token.orgId)).toBe(0);
        const items = await client.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM public.order_items WHERE org_id = $1",
          [token.orgId],
        );
        expect(items.rows[0]?.count).toBe(0);
      });
    } finally {
      spy.mockRestore();
      await withDirect(async (client) => {
        await client.query(
          `DROP TRIGGER IF EXISTS ${triggerName} ON public.order_items`,
        );
        await client.query(`DROP FUNCTION IF EXISTS public.${functionName}()`);
        await cleanupCompanyRows(client, token.orgId);
      });
    }
  }, 120_000);
});
