import type { Client } from "pg";
import { describe, expect, inject, it } from "vitest";
import { z } from "zod";
import { createTestAccessToken } from "./helpers/auth";
import { callTool, textOf } from "./helpers/mcp";
import { cleanupCompanyRows, withDirectClient } from "./helpers/sales-fixtures";

const directDatabaseUrl = inject("testDirectDatabaseUrl");

function withDirect(run: (client: Client) => Promise<void>): Promise<void> {
  return withDirectClient(directDatabaseUrl, run);
}

const orderRowSchema = z.object({
  orderId: z.string(),
  orderDate: z.string(),
  customerName: z.string(),
  customerEmail: z.string(),
  units: z.number().int().nonnegative(),
  revenue: z.string(),
  lineCount: z.number().int().nonnegative(),
});
const listOutputSchema = z.object({
  orders: z.array(orderRowSchema),
  rowCount: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  nextCursor: z.string().nullable(),
});
type ListOutput = z.infer<typeof listOutputSchema>;

const totalsSchema = z.object({
  orders: z.number().int().nonnegative(),
  units: z.number().int().nonnegative(),
  revenue: z.string(),
});
const monthlyRowSchema = z.object({
  month: z.string(),
  orders: z.number().int().nonnegative(),
  units: z.number().int().nonnegative(),
  revenue: z.string(),
  averageOrderValue: z.string(),
});
const productRowSchema = z.object({
  productName: z.string(),
  units: z.number().int().nonnegative(),
  revenue: z.string(),
});
const customerRowSchema = z.object({
  customerName: z.string(),
  customerEmail: z.string(),
  orders: z.number().int().nonnegative(),
  units: z.number().int().nonnegative(),
  revenue: z.string(),
});
const summaryOutputSchema = z.discriminatedUnion("groupBy", [
  z.object({
    groupBy: z.literal("month"),
    rows: z.array(monthlyRowSchema),
    rowCount: z.number().int().nonnegative(),
    hasMore: z.boolean(),
    totals: totalsSchema,
  }),
  z.object({
    groupBy: z.literal("product"),
    rows: z.array(productRowSchema),
    rowCount: z.number().int().nonnegative(),
    hasMore: z.boolean(),
    totals: totalsSchema,
  }),
  z.object({
    groupBy: z.literal("customer"),
    rows: z.array(customerRowSchema),
    rowCount: z.number().int().nonnegative(),
    hasMore: z.boolean(),
    totals: totalsSchema,
  }),
]);
type SummaryOutput = z.infer<typeof summaryOutputSchema>;

async function parseList(
  token: string,
  id: number,
  args: Record<string, unknown>,
): Promise<{ output: ListOutput; text: string }> {
  const result = await callTool(token, id, "list_orders", args);
  expect(result.isError, textOf(result)).toBeUndefined();
  const output = listOutputSchema.parse(result.structuredContent);
  expect(output.rowCount).toBe(output.orders.length);
  expect(output.hasMore).toBe(output.nextCursor !== null);
  return { output, text: textOf(result) };
}

async function parseSummary(
  token: string,
  id: number,
  args: Record<string, unknown>,
): Promise<{ output: SummaryOutput; text: string }> {
  const result = await callTool(token, id, "get_sales_summary", args);
  expect(result.isError, textOf(result)).toBeUndefined();
  const output = summaryOutputSchema.parse(result.structuredContent);
  expect(output.groupBy).toBe(args.groupBy);
  expect(output.rowCount).toBe(output.rows.length);
  return { output, text: textOf(result) };
}

function encodeTestCursor(payload: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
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
  name: string,
  categoryId: string,
  price: string,
): Promise<string> {
  const result = await client.query<{ id: string }>(
    `INSERT INTO public.products (org_id, product_name, category_id, unit_price)
     VALUES ($1, $2, $3::bigint, $4::numeric)
     RETURNING product_id::text AS id`,
    [orgId, name, categoryId, price],
  );
  return result.rows[0]!.id;
}

async function insertOrder(
  client: Client,
  orgId: string,
  orderId: string,
  orderDate: string,
  customerId: string,
): Promise<void> {
  await client.query(
    `INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
     VALUES ($1, $2, $3::date, $4::bigint)`,
    [orgId, orderId, orderDate, customerId],
  );
}

async function insertLine(
  client: Client,
  orgId: string,
  orderId: string,
  productId: string,
  quantity: number,
  unitPrice: string,
): Promise<void> {
  await client.query(
    `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
     VALUES ($1, $2, $3::bigint, $4, $5::numeric)`,
    [orgId, orderId, productId, quantity, unitPrice],
  );
}

async function seedReportingCompanyA(client: Client, orgId: string): Promise<void> {
  const category = await insertCategory(client, orgId, "Reporting Category");
  const blueWidget = await insertProduct(client, orgId, "Blue Widget", category, "10.00");
  const blueWidgetLower = await insertProduct(
    client,
    orgId,
    "blue widget",
    category,
    "12.00",
  );
  const redGadget = await insertProduct(client, orgId, "Red Gadget", category, "5.00");

  const alice = await insertCustomer(
    client,
    orgId,
    "Alice Anderson",
    "alice@example.test",
    "Austin",
  );
  const samOne = await insertCustomer(
    client,
    orgId,
    "Sam Lee",
    "sam.one@example.test",
    "Boston",
  );
  const samTwo = await insertCustomer(
    client,
    orgId,
    "Sam Lee",
    "sam.two@example.test",
    "Chicago",
  );

  await insertOrder(client, orgId, "ORD-0001", "2026-03-15", alice);
  await insertLine(client, orgId, "ORD-0001", blueWidget, 2, "10.00");
  await insertLine(client, orgId, "ORD-0001", redGadget, 1, "5.00");

  await insertOrder(client, orgId, "ORD-0002", "2026-03-15", alice);
  await insertLine(client, orgId, "ORD-0002", blueWidgetLower, 1, "12.00");

  await insertOrder(client, orgId, "ORD-0003", "2026-02-20", samOne);
  await insertLine(client, orgId, "ORD-0003", redGadget, 2, "5.00");

  await insertOrder(client, orgId, "ORD-0004", "2026-01-10", samTwo);
  await insertLine(client, orgId, "ORD-0004", blueWidget, 3, "10.00");

  // A header-only order: listed with zero totals, excluded from sales summaries.
  await insertOrder(client, orgId, "ORD-0005", "2026-04-01", alice);
}

async function seedReportingCompanyB(client: Client, orgId: string): Promise<void> {
  const category = await insertCategory(client, orgId, "Beta Category");
  const customer = await insertCustomer(
    client,
    orgId,
    "Zoe Beta",
    "zoe.beta@example.test",
    "Denver",
  );
  const product = await insertProduct(client, orgId, "Beta Thing", category, "99.00");
  await insertOrder(client, orgId, "B-ORD-0001", "2026-03-15", customer);
  await insertLine(client, orgId, "B-ORD-0001", product, 1, "99.00");
}

function monthDate(offsetFromMarch2025: number): string {
  const monthIndex = 2 + offsetFromMarch2025;
  const year = 2025 + Math.floor(monthIndex / 12);
  const month = (monthIndex % 12) + 1;
  return `${year}-${String(month).padStart(2, "0")}-15`;
}

async function seedCapCompany(client: Client, orgId: string): Promise<void> {
  const category = await insertCategory(client, orgId, "Cap Category");
  const products: string[] = [];
  for (let index = 1; index <= 11; index += 1) {
    const label = String(index).padStart(2, "0");
    products.push(
      await insertProduct(client, orgId, `P${label}`, category, `${index}.00`),
    );
  }
  const customers: string[] = [];
  for (let index = 1; index <= 11; index += 1) {
    const label = String(index).padStart(2, "0");
    customers.push(
      await insertCustomer(
        client,
        orgId,
        `Customer ${label}`,
        `c${label}@example.test`,
        "Austin",
      ),
    );
  }
  for (let orderNumber = 1; orderNumber <= 13; orderNumber += 1) {
    const mapped = (orderNumber - 1) % 11;
    const orderId = `CAP-${String(orderNumber).padStart(2, "0")}`;
    await insertOrder(
      client,
      orgId,
      orderId,
      monthDate(orderNumber - 1),
      customers[mapped]!,
    );
    await insertLine(
      client,
      orgId,
      orderId,
      products[mapped]!,
      1,
      `${orderNumber}.00`,
    );
  }
}

describe("Phase B order listing and sales summaries", () => {
  it("paginates and filters whole orders with stable keyset boundaries and cursor binding", async () => {
    const tokenA = await createTestAccessToken();
    const tokenB = await createTestAccessToken();
    try {
      await withDirect(async (client) => {
        await seedReportingCompanyA(client, tokenA.orgId);
        await seedReportingCompanyB(client, tokenB.orgId);
      });

      const page1 = await parseList(tokenA.accessToken, 10, { limit: 1 });
      expect(Object.keys(page1.output).sort()).toEqual([
        "hasMore",
        "nextCursor",
        "orders",
        "rowCount",
      ]);
      expect(page1.output.orders).toEqual([
        {
          orderId: "ORD-0005",
          orderDate: "2026-04-01",
          customerName: "Alice Anderson",
          customerEmail: "alice@example.test",
          units: 0,
          revenue: "0.00",
          lineCount: 0,
        },
      ]);
      expect(page1.output.hasMore).toBe(true);
      expect(page1.output.nextCursor).toBeTruthy();
      expect(page1.text).toContain("ORD-0005");

      // Changing limit between pages is allowed; equal dates still advance by order ID.
      const page2 = await parseList(tokenA.accessToken, 11, {
        limit: 2,
        cursor: page1.output.nextCursor,
      });
      expect(page2.output.orders.map((row) => row.orderId)).toEqual(["ORD-0002", "ORD-0001"]);
      expect(page2.output.orders[1]).toMatchObject({ units: 3, revenue: "25.00", lineCount: 2 });
      expect(page2.output.hasMore).toBe(true);

      const page3 = await parseList(tokenA.accessToken, 12, {
        limit: 2,
        cursor: page2.output.nextCursor,
      });
      expect(page3.output.orders.map((row) => row.orderId)).toEqual(["ORD-0003", "ORD-0004"]);
      expect(page3.output.hasMore).toBe(false);
      expect(page3.output.nextCursor).toBeNull();

      const march = await parseList(tokenA.accessToken, 13, {
        fromDate: "2026-03-15",
        toDate: "2026-03-15",
      });
      expect(march.output.orders.map((row) => row.orderId)).toEqual(["ORD-0002", "ORD-0001"]);

      const samByName = await parseList(tokenA.accessToken, 14, { customer: "sam lee" });
      expect(samByName.output.orders.map((row) => row.orderId)).toEqual(["ORD-0003", "ORD-0004"]);

      const samByEmail = await parseList(tokenA.accessToken, 15, {
        customer: "  SAM.ONE@EXAMPLE.TEST  ",
      });
      expect(samByEmail.output.orders.map((row) => row.orderId)).toEqual(["ORD-0003"]);

      const fromMarch15 = await parseList(tokenA.accessToken, 26, {
        fromDate: "2026-03-15",
      });
      expect(fromMarch15.output.orders.map((row) => row.orderId)).toEqual([
        "ORD-0005",
        "ORD-0002",
        "ORD-0001",
      ]);

      const throughFebruary20 = await parseList(tokenA.accessToken, 27, {
        toDate: "2026-02-20",
      });
      expect(throughFebruary20.output.orders.map((row) => row.orderId)).toEqual([
        "ORD-0003",
        "ORD-0004",
      ]);

      const combinedFilters = await parseList(tokenA.accessToken, 28, {
        fromDate: "2026-03-01",
        toDate: "2026-03-31",
        customer: "alice@example.test",
        product: "red gadget",
      });
      expect(combinedFilters.output.orders).toEqual([
        {
          orderId: "ORD-0001",
          orderDate: "2026-03-15",
          customerName: "Alice Anderson",
          customerEmail: "alice@example.test",
          units: 3,
          revenue: "25.00",
          lineCount: 2,
        },
      ]);

      const byProduct = await parseList(tokenA.accessToken, 16, {
        product: "BLUE WIDGET",
      });
      expect(byProduct.output.orders.map((row) => row.orderId)).toEqual([
        "ORD-0002",
        "ORD-0001",
        "ORD-0004",
      ]);
      expect(byProduct.output.orders[1]).toMatchObject({
        units: 3,
        revenue: "25.00",
        lineCount: 2,
      });
      expect(byProduct.text).toContain("whole orders");

      const april = await parseList(tokenA.accessToken, 17, {
        fromDate: "2026-04-01",
        toDate: "2026-04-01",
      });
      expect(april.output.orders).toMatchObject([
        { orderId: "ORD-0005", units: 0, revenue: "0.00", lineCount: 0 },
      ]);

      const none = await parseList(tokenA.accessToken, 18, { product: "No Such Product" });
      expect(none.output).toEqual({
        orders: [],
        rowCount: 0,
        hasMore: false,
        nextCursor: null,
      });
      expect(none.text).toContain("No orders match");

      const filteredPage1 = await parseList(tokenA.accessToken, 29, {
        product: "Blue Widget",
        limit: 1,
      });
      expect(filteredPage1.output.orders.map((row) => row.orderId)).toEqual(["ORD-0002"]);
      expect(filteredPage1.output.hasMore).toBe(true);
      const filteredPage2 = await parseList(tokenA.accessToken, 30, {
        product: "Blue Widget",
        limit: 2,
        cursor: filteredPage1.output.nextCursor,
      });
      expect(filteredPage2.output.orders.map((row) => row.orderId)).toEqual([
        "ORD-0001",
        "ORD-0004",
      ]);
      expect(filteredPage2.output.hasMore).toBe(false);
      expect(filteredPage2.output.nextCursor).toBeNull();

      const maxLimit = await parseList(tokenA.accessToken, 31, { limit: 50 });
      expect(maxLimit.output.orders).toHaveLength(5);
      expect(maxLimit.output.hasMore).toBe(false);
      expect(maxLimit.output.nextCursor).toBeNull();

      const companyBList = await parseList(tokenB.accessToken, 19, {});
      expect(companyBList.output.orders.map((row) => row.orderId)).toEqual(["B-ORD-0001"]);
      const companyAFilterForB = await parseList(tokenA.accessToken, 20, {
        customer: "Zoe Beta",
      });
      expect(companyAFilterForB.output.orders).toEqual([]);

      const companyASummary = await parseSummary(tokenA.accessToken, 24, { groupBy: "product" });
      expect(JSON.stringify(companyASummary.output)).not.toContain("Beta Thing");
      const companyBSummary = await parseSummary(tokenB.accessToken, 25, { groupBy: "month" });
      expect(companyBSummary.output.totals).toEqual({
        orders: 1,
        units: 1,
        revenue: "99.00",
      });
      expect(JSON.stringify(companyBSummary.output)).not.toContain("Alice");

      const malformedCursor = await callTool(tokenA.accessToken, 21, "list_orders", {
        cursor: "not a valid cursor!",
      });
      expect(malformedCursor.isError).toBe(true);
      expect(textOf(malformedCursor).toLowerCase()).toContain("cursor");
      expect(malformedCursor.structuredContent).toBeUndefined();

      const maxLengthCursor = await callTool(tokenA.accessToken, 32, "list_orders", {
        cursor: "A".repeat(4096),
      });
      expect(maxLengthCursor.isError).toBe(true);
      expect(textOf(maxLengthCursor).toLowerCase()).toContain("not valid");
      expect(maxLengthCursor.structuredContent).toBeUndefined();

      const oversizedCursor = await callTool(tokenA.accessToken, 33, "list_orders", {
        cursor: "A".repeat(4097),
      });
      expect(oversizedCursor.isError).toBe(true);
      expect(textOf(oversizedCursor).toLowerCase()).toContain("cursor");
      expect(textOf(oversizedCursor).toLowerCase()).not.toContain("not valid");
      expect(oversizedCursor.structuredContent).toBeUndefined();

      const yearZeroCursor = await callTool(tokenA.accessToken, 34, "list_orders", {
        cursor: encodeTestCursor({
          v: 1,
          d: "0000-01-01",
          i: "ORD-0005",
          f: "0".repeat(64),
        }),
      });
      expect(yearZeroCursor.isError).toBe(true);
      expect(textOf(yearZeroCursor).toLowerCase()).toContain("not valid");
      expect(yearZeroCursor.structuredContent).toBeUndefined();

      const mismatchedFilters = await callTool(tokenA.accessToken, 22, "list_orders", {
        fromDate: "2026-03-15",
        cursor: page1.output.nextCursor,
      });
      expect(mismatchedFilters.isError).toBe(true);
      expect(textOf(mismatchedFilters).toLowerCase()).toContain("does not match");

      const crossCompanyCursor = await callTool(tokenB.accessToken, 23, "list_orders", {
        cursor: page1.output.nextCursor,
      });
      expect(crossCompanyCursor.isError).toBe(true);
      expect(textOf(crossCompanyCursor).toLowerCase()).toContain("does not match");
    } finally {
      await withDirect(async (client) => {
        await cleanupCompanyRows(client, tokenA.orgId);
        await cleanupCompanyRows(client, tokenB.orgId);
      });
    }
  }, 180_000);

  it("summarizes by month, product and customer with full-range totals and question parity", async () => {
    const tokenA = await createTestAccessToken();
    try {
      await withDirect(async (client) => {
        await seedReportingCompanyA(client, tokenA.orgId);
      });

      const monthly = await parseSummary(tokenA.accessToken, 30, { groupBy: "month" });
      expect(monthly.output).toEqual({
        groupBy: "month",
        rows: [
          {
            month: "2026-01",
            orders: 1,
            units: 3,
            revenue: "30.00",
            averageOrderValue: "30.00",
          },
          {
            month: "2026-02",
            orders: 1,
            units: 2,
            revenue: "10.00",
            averageOrderValue: "10.00",
          },
          {
            month: "2026-03",
            orders: 2,
            units: 4,
            revenue: "37.00",
            averageOrderValue: "18.50",
          },
        ],
        rowCount: 3,
        hasMore: false,
        totals: { orders: 4, units: 9, revenue: "77.00" },
      });
      expect(monthly.text).toContain("2026-03");
      expect(monthly.text).toContain("77.00");

      const byProduct = await parseSummary(tokenA.accessToken, 31, { groupBy: "product" });
      expect(byProduct.output).toEqual({
        groupBy: "product",
        rows: [
          { productName: "Blue Widget", units: 5, revenue: "50.00" },
          { productName: "Red Gadget", units: 3, revenue: "15.00" },
          { productName: "blue widget", units: 1, revenue: "12.00" },
        ],
        rowCount: 3,
        hasMore: false,
        totals: { orders: 4, units: 9, revenue: "77.00" },
      });

      const byCustomer = await parseSummary(tokenA.accessToken, 32, { groupBy: "customer" });
      expect(byCustomer.output).toEqual({
        groupBy: "customer",
        rows: [
          {
            customerName: "Alice Anderson",
            customerEmail: "alice@example.test",
            orders: 2,
            units: 4,
            revenue: "37.00",
          },
          {
            customerName: "Sam Lee",
            customerEmail: "sam.two@example.test",
            orders: 1,
            units: 3,
            revenue: "30.00",
          },
          {
            customerName: "Sam Lee",
            customerEmail: "sam.one@example.test",
            orders: 1,
            units: 2,
            revenue: "10.00",
          },
        ],
        rowCount: 3,
        hasMore: false,
        totals: { orders: 4, units: 9, revenue: "77.00" },
      });

      for (const [index, [question, summaryRows]] of [
        ["monthly_revenue", monthly.output.rows],
        ["top_products", byProduct.output.rows],
        ["best_customers", byCustomer.output.rows],
      ].entries()) {
        const answer = await callTool(tokenA.accessToken, 33 + index, "answer_business_question", {
          question,
        });
        expect(answer.isError, textOf(answer)).toBeUndefined();
        const output = answer.structuredContent as { rows: unknown };
        expect(output.rows).toEqual(summaryRows);
      }

      const march = await parseSummary(tokenA.accessToken, 40, {
        groupBy: "month",
        fromDate: "2026-03-15",
        toDate: "2026-03-15",
      });
      expect(march.output).toEqual({
        groupBy: "month",
        rows: [
          {
            month: "2026-03",
            orders: 2,
            units: 4,
            revenue: "37.00",
            averageOrderValue: "18.50",
          },
        ],
        rowCount: 1,
        hasMore: false,
        totals: { orders: 2, units: 4, revenue: "37.00" },
      });
      expect(march.text).toContain("2026-03-15");

      const april = await parseSummary(tokenA.accessToken, 41, {
        groupBy: "month",
        fromDate: "2026-04-01",
        toDate: "2026-04-30",
      });
      expect(april.output).toEqual({
        groupBy: "month",
        rows: [],
        rowCount: 0,
        hasMore: false,
        totals: { orders: 0, units: 0, revenue: "0.00" },
      });
      expect(april.text).toContain("No sales data");

      const januaryFebruaryProducts = await parseSummary(tokenA.accessToken, 42, {
        groupBy: "product",
        fromDate: "2026-01-01",
        toDate: "2026-02-28",
      });
      expect(januaryFebruaryProducts.output).toEqual({
        groupBy: "product",
        rows: [
          { productName: "Blue Widget", units: 3, revenue: "30.00" },
          { productName: "Red Gadget", units: 2, revenue: "10.00" },
        ],
        rowCount: 2,
        hasMore: false,
        totals: { orders: 2, units: 5, revenue: "40.00" },
      });

      const fromFebruary20 = await parseSummary(tokenA.accessToken, 43, {
        groupBy: "month",
        fromDate: "2026-02-20",
      });
      expect(fromFebruary20.output).toEqual({
        groupBy: "month",
        rows: [
          {
            month: "2026-02",
            orders: 1,
            units: 2,
            revenue: "10.00",
            averageOrderValue: "10.00",
          },
          {
            month: "2026-03",
            orders: 2,
            units: 4,
            revenue: "37.00",
            averageOrderValue: "18.50",
          },
        ],
        rowCount: 2,
        hasMore: false,
        totals: { orders: 3, units: 6, revenue: "47.00" },
      });

      const throughFebruaryProducts = await parseSummary(tokenA.accessToken, 44, {
        groupBy: "product",
        toDate: "2026-02-28",
      });
      expect(throughFebruaryProducts.output).toEqual({
        groupBy: "product",
        rows: [
          { productName: "Blue Widget", units: 3, revenue: "30.00" },
          { productName: "Red Gadget", units: 2, revenue: "10.00" },
        ],
        rowCount: 2,
        hasMore: false,
        totals: { orders: 2, units: 5, revenue: "40.00" },
      });

      const customerRange = await parseSummary(tokenA.accessToken, 45, {
        groupBy: "customer",
        fromDate: "2026-02-01",
        toDate: "2026-03-31",
      });
      expect(customerRange.output).toEqual({
        groupBy: "customer",
        rows: [
          {
            customerName: "Alice Anderson",
            customerEmail: "alice@example.test",
            orders: 2,
            units: 4,
            revenue: "37.00",
          },
          {
            customerName: "Sam Lee",
            customerEmail: "sam.one@example.test",
            orders: 1,
            units: 2,
            revenue: "10.00",
          },
        ],
        rowCount: 2,
        hasMore: false,
        totals: { orders: 3, units: 6, revenue: "47.00" },
      });
    } finally {
      await withDirect(async (client) => {
        await cleanupCompanyRows(client, tokenA.orgId);
      });
    }
  }, 180_000);

  it("caps long summaries while keeping totals over the full range", async () => {
    const token = await createTestAccessToken();
    try {
      await withDirect(async (client) => {
        await seedCapCompany(client, token.orgId);
      });

      const monthly = await parseSummary(token.accessToken, 50, { groupBy: "month" });
      expect(monthly.output.groupBy).toBe("month");
      expect(monthly.output.rows).toHaveLength(12);
      expect(monthly.output.rows[0]).toEqual({
        month: "2025-04",
        orders: 1,
        units: 1,
        revenue: "2.00",
        averageOrderValue: "2.00",
      });
      expect(monthly.output.rows.at(-1)).toEqual({
        month: "2026-03",
        orders: 1,
        units: 1,
        revenue: "13.00",
        averageOrderValue: "13.00",
      });
      expect(monthly.output.hasMore).toBe(true);
      expect(monthly.output.totals).toEqual({ orders: 13, units: 13, revenue: "91.00" });
      expect(monthly.text).toContain("latest 12 months");
      expect(monthly.text).toContain("91.00");

      const products = await parseSummary(token.accessToken, 51, { groupBy: "product" });
      expect(products.output.groupBy).toBe("product");
      expect(products.output.rows.map((row) => row.productName)).toEqual([
        "P02",
        "P01",
        "P11",
        "P10",
        "P09",
        "P08",
        "P07",
        "P06",
        "P05",
        "P04",
      ]);
      expect(products.output.rows[0]).toEqual({
        productName: "P02",
        units: 2,
        revenue: "15.00",
      });
      expect(products.output.hasMore).toBe(true);
      expect(products.output.totals).toEqual({ orders: 13, units: 13, revenue: "91.00" });
      expect(products.text).toContain("top 10 products");
      expect(products.text).toContain("91.00");

      const customers = await parseSummary(token.accessToken, 52, { groupBy: "customer" });
      expect(customers.output.groupBy).toBe("customer");
      expect(customers.output.rows).toHaveLength(10);
      expect(customers.output.rows[0]).toEqual({
        customerName: "Customer 02",
        customerEmail: "c02@example.test",
        orders: 2,
        units: 2,
        revenue: "15.00",
      });
      expect(customers.output.rows[1]).toEqual({
        customerName: "Customer 01",
        customerEmail: "c01@example.test",
        orders: 2,
        units: 2,
        revenue: "13.00",
      });
      expect(customers.output.hasMore).toBe(true);
      expect(customers.output.totals).toEqual({ orders: 13, units: 13, revenue: "91.00" });
      expect(customers.text).toContain("top 10 customers");
      expect(customers.text).toContain("91.00");
    } finally {
      await withDirect(async (client) => {
        await cleanupCompanyRows(client, token.orgId);
      });
    }
  }, 120_000);

  it("returns empty results safely and rejects reversed date ranges", async () => {
    const empty = await createTestAccessToken();

    const list = await parseList(empty.accessToken, 60, {});
    expect(list.output).toEqual({
      orders: [],
      rowCount: 0,
      hasMore: false,
      nextCursor: null,
    });
    expect(list.text).toContain("No orders match");

    const summary = await parseSummary(empty.accessToken, 61, { groupBy: "month" });
    expect(summary.output).toEqual({
      groupBy: "month",
      rows: [],
      rowCount: 0,
      hasMore: false,
      totals: { orders: 0, units: 0, revenue: "0.00" },
    });
    expect(summary.text).toContain("No sales data");
    expect(summary.text).toContain("0.00");

    for (const [index, [name, args, hint, detail]] of [
      ["list_orders", { fromDate: "2026-03-31", toDate: "2026-03-01" }, "todate"],
      [
        "get_sales_summary",
        { groupBy: "month", fromDate: "2026-03-31", toDate: "2026-03-01" },
        "todate",
      ],
      ["list_orders", { fromDate: "0000-01-01" }, "fromdate", "0001"],
      ["list_orders", { toDate: "0000-12-31" }, "todate", "0001"],
      ["get_sales_summary", { groupBy: "month", fromDate: "0000-01-01" }, "fromdate", "0001"],
      [
        "get_sales_summary",
        { groupBy: "customer", toDate: "0000-12-31" },
        "todate",
        "0001",
      ],
      ["get_sales_summary", { groupBy: "week" }, "groupby"],
    ].entries()) {
      const rejected = await callTool(empty.accessToken, 62 + index, name, args);
      expect(rejected.isError).toBe(true);
      expect(textOf(rejected).toLowerCase()).toContain(hint);
      if (detail) expect(textOf(rejected)).toContain(detail);
      expect(rejected.structuredContent).toBeUndefined();
    }
  }, 60_000);
});
