import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { z } from "zod";
import { seedCompanyFromDemo } from "../db/seed";
import { SALES_QUESTIONS } from "../src/sales-questions";
import { databaseToolError } from "../src/tool-result";
import { createTestAccessToken } from "./helpers/auth";
import {
  callTool,
  postMcp,
  readMcpResult,
  readToolResult,
  textOf,
  type ToolResult,
} from "./helpers/mcp";
import { cleanupCompanyRows, withDirectClient } from "./helpers/sales-fixtures";

const directDatabaseUrl = inject("testDirectDatabaseUrl");

const toolDefinitionSchema = z.object({
  name: z.string(),
  description: z.string(),
  inputSchema: z.record(z.string(), z.unknown()).optional(),
  outputSchema: z.record(z.string(), z.unknown()).optional(),
  annotations: z.object({
    readOnlyHint: z.boolean().optional(),
    destructiveHint: z.boolean().optional(),
    idempotentHint: z.boolean().optional(),
    openWorldHint: z.boolean().optional(),
  }).passthrough().optional(),
}).passthrough();

const schemaColumnSchema = z.object({
  name: z.string(),
  dataType: z.string(),
  nullable: z.boolean(),
  identity: z.boolean(),
  primaryKey: z.boolean(),
});

const describeSchemaOutputSchema = z.object({
  tables: z.array(z.object({
    table: z.string(),
    columns: z.array(schemaColumnSchema),
    primaryKey: z.array(z.string()),
    uniqueKeys: z.array(z.object({
      name: z.string(),
      columns: z.array(z.string()),
    })),
    foreignKeys: z.array(z.object({
      name: z.string(),
      columns: z.array(z.string()),
      references: z.object({
        table: z.string(),
        columns: z.array(z.string()),
      }),
    })),
  })),
});

const cellSchema = z.union([z.string(), z.number().int(), z.null()]);
const rowSchema = z.record(z.string(), cellSchema);

const answerOutputSchema = z.object({
  question: z.string(),
  columns: z.array(z.string()),
  rows: z.array(rowSchema),
  rowCount: z.number().int().nonnegative(),
});

const compareOutputSchema = z.object({
  question: z.string(),
  match: z.boolean(),
  differenceCount: z.number().int().nonnegative(),
  flatRowCount: z.number().int().nonnegative(),
  normalizedRowCount: z.number().int().nonnegative(),
  differences: z.array(z.object({
    key: z.string(),
    flat: rowSchema.nullable(),
    normalized: rowSchema.nullable(),
    changedFields: z.array(z.string()),
  })),
  anomalies: z.object({
    unmatchedFlatProducts: z.array(z.object({
      productName: z.string(),
      orders: z.number().int(),
      units: z.number().int(),
      revenue: z.string(),
    })),
    unmatchedFlatProductsTotal: z.number().int().nonnegative(),
    cityDrift: z.array(z.object({
      customerName: z.string(),
      customerEmail: z.string(),
      currentCity: z.string(),
      flatCityCount: z.number().int(),
      flatCities: z.array(z.object({
        city: z.string(),
        orders: z.number().int(),
      })),
    })),
    cityDriftTotal: z.number().int().nonnegative(),
    totals: z.object({
      flatLines: z.number().int(),
      normalizedLines: z.number().int(),
      flatOrders: z.number().int(),
      normalizedOrders: z.number().int(),
      flatUnits: z.number().int(),
      normalizedUnits: z.number().int(),
      flatRevenue: z.string(),
      normalizedRevenue: z.string(),
      reconciles: z.boolean(),
    }),
  }),
});

type AnswerOutput = z.infer<typeof answerOutputSchema>;
type CompareOutput = z.infer<typeof compareOutputSchema>;

const MONEY = /^\d+\.\d{2}$/;
const PERCENT = /^-?\d+\.\d{2}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

const EXPECTED_ANOMALIES: CompareOutput["anomalies"] = {
  unmatchedFlatProducts: [{
    productName: "Desk Organizer, Pen Cup",
    orders: 3,
    units: 6,
    revenue: "108.00",
  }],
  unmatchedFlatProductsTotal: 1,
  cityDrift: [{
    customerName: "Maya Patel",
    customerEmail: "maya.patel@example.com",
    currentCity: "Denver",
    flatCityCount: 2,
    flatCities: [
      { city: "Columbus", orders: 2 },
      { city: "Denver", orders: 2 },
    ],
  }],
  cityDriftTotal: 1,
  totals: {
    flatLines: 350,
    normalizedLines: 353,
    flatOrders: 180,
    normalizedOrders: 180,
    flatUnits: 1576,
    normalizedUnits: 1576,
    flatRevenue: "61426.35",
    normalizedRevenue: "61426.35",
    reconciles: true,
  },
};

const DIFFERING_QUESTIONS = new Set(["top_products", "sales_by_city"]);

let demoToken = "";
let demoOrgId = "";

beforeAll(async () => {
  const token = await createTestAccessToken();
  demoToken = token.accessToken;
  demoOrgId = token.orgId;
  // Tools read the org from the verified token, so give this real test company
  // a copy of the demo data to exercise every question and comparison.
  await withDirectClient(directDatabaseUrl, async (client) => {
    await seedCompanyFromDemo(client, demoOrgId);
  });
});

afterAll(async () => {
  if (!demoOrgId) return;
  await withDirectClient(directDatabaseUrl, async (client) => {
    await cleanupCompanyRows(client, demoOrgId);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function parseAnswer(token: string, id: number, question: string): Promise<AnswerOutput> {
  return callTool(token, id, "answer_business_question", { question }).then((result) => {
    expect(result.isError, textOf(result)).toBeUndefined();
    const output = answerOutputSchema.parse(result.structuredContent);
    expect(output.question).toBe(question);
    expect(output.rowCount).toBe(output.rows.length);
    for (const row of output.rows) {
      expect(Object.keys(row)).toEqual(output.columns);
    }
    return output;
  });
}

async function parseCompare(
  token: string,
  id: number,
  question: string,
): Promise<{ output: CompareOutput; text: string }> {
  const result = await callTool(token, id, "compare_designs", { question });
  expect(result.isError, textOf(result)).toBeUndefined();
  const output = compareOutputSchema.parse(result.structuredContent);
  expect(output.question).toBe(question);
  return { output, text: textOf(result) };
}

function asNumber(value: unknown): number {
  expect(typeof value).toBe("number");
  return value as number;
}

function asString(value: unknown): string {
  expect(typeof value).toBe("string");
  return value as string;
}

describe("Step 05 sales MCP server", () => {
  it("lists seven clearly named tools with safe annotations", async () => {
    const response = await postMcp(demoToken, 1, "tools/list");
    expect(response.status, await response.clone().text()).toBe(200);
    const result = await readMcpResult(response) as { tools?: unknown };
    const listedTools = z.array(toolDefinitionSchema).parse(result.tools);

    expect(listedTools.map((tool) => tool.name)).toEqual([
      "describe_schema",
      "answer_business_question",
      "compare_designs",
      "list_orders",
      "get_sales_summary",
      "create_order",
      "list_company_members",
    ]);
    for (const tool of listedTools) {
      expect(tool.description.trim().length, tool.name).toBeGreaterThan(0);
      if (tool.name === "create_order") {
        expect(tool.annotations, tool.name).toMatchObject({
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        });
      } else {
        expect(tool.annotations, tool.name).toMatchObject({
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        });
      }
    }

    const answerTool = listedTools.find((tool) => tool.name === "answer_business_question");
    const questionProperty = (answerTool?.inputSchema?.properties as Record<string, unknown> | undefined)
      ?.question as { enum?: unknown } | undefined;
    expect(questionProperty?.enum).toEqual([...SALES_QUESTIONS]);
    expect(answerTool?.description).toContain("never accepts SQL");

    const compareTool = listedTools.find((tool) => tool.name === "compare_designs");
    expect(compareTool?.description).toContain("never accepts SQL");
    expect(compareTool?.description).toContain("always reports");

    const listOrdersTool = listedTools.find((tool) => tool.name === "list_orders");
    expect(listOrdersTool?.description).toContain("never accepts SQL");
    expect(listOrdersTool?.description).toContain("nextCursor");
    const listProperties = listOrdersTool?.inputSchema?.properties as
      | Record<string, unknown>
      | undefined;
    expect(Object.keys(listProperties ?? {}).sort()).toEqual([
      "cursor",
      "customer",
      "fromDate",
      "limit",
      "product",
      "toDate",
    ]);

    const summaryTool = listedTools.find((tool) => tool.name === "get_sales_summary");
    expect(summaryTool?.description).toContain("never accepts SQL");
    expect(summaryTool?.description).toContain("full filtered range");
    const summaryProperties = summaryTool?.inputSchema?.properties as
      | Record<string, unknown>
      | undefined;
    expect(Object.keys(summaryProperties ?? {}).sort()).toEqual([
      "fromDate",
      "groupBy",
      "toDate",
    ]);

    const createOrderTool = listedTools.find((tool) => tool.name === "create_order");
    expect(createOrderTool?.description).toContain("single transaction");
    expect(createOrderTool?.description).toContain("current product price");
    expect(createOrderTool?.description).toContain("never supply a price or total");
    expect(createOrderTool?.description).toContain("Strict input validation");
    const createProperties = createOrderTool?.inputSchema?.properties as
      | Record<string, unknown>
      | undefined;
    expect(Object.keys(createProperties ?? {}).sort()).toEqual([
      "customerEmail",
      "items",
      "orderDate",
      "orderId",
    ]);
    const createItems = createProperties?.items as
      | { items?: { properties?: Record<string, unknown> } }
      | undefined;
    expect(Object.keys(createItems?.items?.properties ?? {}).sort()).toEqual([
      "productName",
      "quantity",
    ]);
  });

  it("no longer exposes note resources or the summarize_notes prompt", async () => {
    for (const method of ["resources/list", "resources/templates/list", "prompts/list"]) {
      const response = await postMcp(demoToken, 2, method);
      const body = await response.text();
      expect(body).not.toContain("note://");
      expect(body).not.toContain("summarize_notes");
      expect(body).not.toContain("list_notes");
      expect(body).not.toContain("get_note");
    }
  });

  it("describes only the six sales tables with columns, keys and links", async () => {
    const result = await callTool(demoToken, 10, "describe_schema", {});
    expect(result.isError, textOf(result)).toBeUndefined();
    const output = describeSchemaOutputSchema.parse(result.structuredContent);

    expect(output.tables.map((table) => table.table)).toEqual([
      "public.customers",
      "public.categories",
      "public.products",
      "public.orders",
      "public.order_items",
      "staging.flat_sales",
    ]);
    for (const table of output.tables) {
      expect(Object.keys(table)).toEqual([
        "table",
        "columns",
        "primaryKey",
        "uniqueKeys",
        "foreignKeys",
      ]);
      for (const column of table.columns) {
        expect(Object.keys(column)).toEqual([
          "name",
          "dataType",
          "nullable",
          "identity",
          "primaryKey",
        ]);
        expect(column.nullable).toBe(false);
      }
    }

    const customers = output.tables.find((table) => table.table === "public.customers");
    expect(customers?.columns.map((column) => column.name)).toEqual([
      "org_id",
      "customer_id",
      "customer_name",
      "customer_email",
      "customer_city",
    ]);
    expect(customers?.columns.find((column) => column.name === "customer_id")).toMatchObject({
      identity: true,
      primaryKey: true,
    });
    expect(customers?.primaryKey).toEqual(["org_id", "customer_id"]);
    expect(customers?.uniqueKeys).toEqual([{
      name: "customers_org_id_customer_email_key",
      columns: ["org_id", "customer_email"],
    }]);

    const orders = output.tables.find((table) => table.table === "public.orders");
    expect(orders?.foreignKeys).toEqual([{
      name: "orders_customer_fkey",
      columns: ["org_id", "customer_id"],
      references: { table: "public.customers", columns: ["org_id", "customer_id"] },
    }]);

    const orderItems = output.tables.find((table) => table.table === "public.order_items");
    expect(orderItems?.primaryKey).toEqual(["org_id", "order_id", "product_id"]);
    expect(orderItems?.foreignKeys.map((key) => key.references.table).sort()).toEqual([
      "public.orders",
      "public.products",
    ]);

    const flatSales = output.tables.find((table) => table.table === "staging.flat_sales");
    expect(flatSales?.primaryKey).toEqual(["row_id"]);
    expect(flatSales?.columns.find((column) => column.name === "row_id")?.identity).toBe(true);
    expect(flatSales?.uniqueKeys).toEqual([]);
    expect(flatSales?.foreignKeys).toEqual([]);

    const serialized = JSON.stringify(output);
    expect(serialized).not.toContain("schema_migrations");
    expect(serialized).not.toContain("customers_org_id_lower_customer_email_key");
    expect(serialized).not.toContain("indexdef");
    expect(serialized).not.toContain("CHECK");
    expect(textOf(result)).toContain("public.customers");
    expect(textOf(result)).toContain("staging.flat_sales");
  });

  it("answers the ten fixed business questions with bounded formatted rows", async () => {
    const monthly = await parseAnswer(demoToken, 20, "monthly_revenue");
    expect(monthly.columns).toEqual(["month", "orders", "units", "revenue", "averageOrderValue"]);
    expect(monthly.rows).toHaveLength(12);
    expect(monthly.rows[0]?.month).toBe("2026-01");
    expect(monthly.rows.at(-1)?.month).toBe("2026-12");
    for (const row of monthly.rows) {
      expect(row.month).toMatch(/^\d{4}-\d{2}$/);
      expect(Number.isInteger(asNumber(row.orders))).toBe(true);
      expect(Number.isInteger(asNumber(row.units))).toBe(true);
      expect(asString(row.revenue)).toMatch(MONEY);
      expect(asString(row.averageOrderValue)).toMatch(MONEY);
    }
    expect(monthly.rows.reduce((sum, row) => sum + asNumber(row.orders), 0)).toBe(180);
    expect(monthly.rows.reduce((sum, row) => sum + asNumber(row.units), 0)).toBe(1576);

    const growth = await parseAnswer(demoToken, 21, "monthly_growth");
    expect(growth.columns).toEqual(["month", "revenue", "previousMonthRevenue", "changePercent"]);
    expect(growth.rows).toHaveLength(12);
    expect(growth.rows[0]).toMatchObject({
      month: "2026-01",
      previousMonthRevenue: null,
      changePercent: null,
    });
    for (const row of growth.rows.slice(1)) {
      expect(asString(row.revenue)).toMatch(MONEY);
      expect(asString(row.previousMonthRevenue)).toMatch(MONEY);
      expect(asString(row.changePercent)).toMatch(PERCENT);
    }
    expect(growth.rows.at(-1)?.revenue).toBe(monthly.rows.at(-1)?.revenue);
    expect(growth.rows.at(-1)?.previousMonthRevenue).toBe(monthly.rows.at(-2)?.revenue);

    const topProducts = await parseAnswer(demoToken, 22, "top_products");
    expect(topProducts.columns).toEqual(["productName", "units", "revenue"]);
    expect(topProducts.rows).toHaveLength(10);
    for (const row of topProducts.rows) {
      expect(asString(row.productName)).not.toContain(",");
      expect(asString(row.revenue)).toMatch(MONEY);
    }
    expect(topProducts.rows.some((row) => row.productName === "Desk Organizer, Pen Cup")).toBe(false);
    const productRevenues = topProducts.rows.map((row) => Number(row.revenue));
    expect(productRevenues).toEqual([...productRevenues].sort((a, b) => b - a));

    const topCategories = await parseAnswer(demoToken, 23, "top_categories");
    expect(topCategories.columns).toEqual(["categoryName", "units", "revenue"]);
    expect(topCategories.rows.length).toBeGreaterThan(0);
    expect(topCategories.rows.length).toBeLessThanOrEqual(10);
    const categoryRevenues = topCategories.rows.map((row) => Number(row.revenue));
    expect(categoryRevenues).toEqual([...categoryRevenues].sort((a, b) => b - a));

    const bestCustomers = await parseAnswer(demoToken, 24, "best_customers");
    expect(bestCustomers.columns).toEqual([
      "customerName",
      "customerEmail",
      "orders",
      "units",
      "revenue",
    ]);
    expect(bestCustomers.rows).toHaveLength(10);
    for (const row of bestCustomers.rows) {
      expect(asString(row.customerEmail)).toContain("@");
      expect(asString(row.revenue)).toMatch(MONEY);
    }
    const customerRevenues = bestCustomers.rows.map((row) => Number(row.revenue));
    expect(customerRevenues).toEqual([...customerRevenues].sort((a, b) => b - a));

    const topByMonth = await parseAnswer(demoToken, 25, "top_customers_by_month");
    expect(topByMonth.columns).toEqual([
      "month",
      "customerName",
      "customerEmail",
      "orders",
      "units",
      "revenue",
    ]);
    expect(topByMonth.rows.length).toBeLessThanOrEqual(36);
    const byMonth = new Map<string, Array<Record<string, unknown>>>();
    for (const row of topByMonth.rows) {
      const month = asString(row.month);
      expect(row.revenue === null ? null : asString(row.revenue)).toMatch(MONEY);
      const group = byMonth.get(month) ?? [];
      group.push(row);
      byMonth.set(month, group);
    }
    expect(byMonth.size).toBeLessThanOrEqual(12);
    expect(byMonth.has("2026-12")).toBe(true);
    for (const rows of byMonth.values()) {
      expect(rows.length).toBeLessThanOrEqual(3);
      const revenues = rows.map((row) => Number(row.revenue));
      expect(revenues).toEqual([...revenues].sort((a, b) => b - a));
    }
    const latestMonthRows = byMonth.get("2026-12") ?? [];
    expect(latestMonthRows[0]?.month).toBe("2026-12");
    expect(latestMonthRows[0]?.revenue).toBe(
      [...latestMonthRows].map((row) => row.revenue).sort((a, b) => Number(b) - Number(a))[0],
    );

    const byCity = await parseAnswer(demoToken, 26, "sales_by_city");
    expect(byCity.columns).toEqual(["city", "orders", "units", "revenue"]);
    expect(byCity.rows.length).toBeGreaterThan(0);
    expect(byCity.rows.length).toBeLessThanOrEqual(10);
    expect(byCity.rows.some((row) => row.city === "Denver")).toBe(true);
    const cityRevenues = byCity.rows.map((row) => Number(row.revenue));
    expect(cityRevenues).toEqual([...cityRevenues].sort((a, b) => b - a));

    const largestOrders = await parseAnswer(demoToken, 27, "largest_orders");
    expect(largestOrders.columns).toEqual([
      "orderId",
      "orderDate",
      "customerName",
      "units",
      "revenue",
    ]);
    expect(largestOrders.rows).toHaveLength(10);
    for (const row of largestOrders.rows) {
      expect(asString(row.orderId)).toMatch(/^SO-/);
      expect(asString(row.orderDate)).toMatch(DATE);
      expect(asString(row.revenue)).toMatch(MONEY);
    }
    const orderRevenues = largestOrders.rows.map((row) => Number(row.revenue));
    expect(orderRevenues).toEqual([...orderRevenues].sort((a, b) => b - a));

    const repeat = await parseAnswer(demoToken, 28, "repeat_customer_rate");
    expect(repeat.columns).toEqual([
      "customers",
      "repeatCustomers",
      "repeatCustomerRate",
      "repeatRevenueShare",
    ]);
    expect(repeat.rows).toHaveLength(1);
    const repeatRow = repeat.rows[0]!;
    expect(repeatRow.customers).toBe(40);
    const repeatCustomers = asNumber(repeatRow.repeatCustomers);
    expect(repeatCustomers).toBeGreaterThan(0);
    expect(repeatCustomers).toBeLessThan(40);
    expect(asString(repeatRow.repeatCustomerRate)).toMatch(MONEY);
    expect(asString(repeatRow.repeatRevenueShare)).toMatch(MONEY);
    expect(Number(repeatRow.repeatCustomerRate)).toBeCloseTo((100 * repeatCustomers) / 40, 2);
    expect(Number(repeatRow.repeatRevenueShare)).toBeGreaterThan(0);
    expect(Number(repeatRow.repeatRevenueShare)).toBeLessThanOrEqual(100);

    const weekday = await parseAnswer(demoToken, 29, "sales_by_weekday");
    expect(weekday.columns).toEqual(["weekday", "orders", "units", "revenue"]);
    expect(weekday.rows.map((row) => row.weekday)).toEqual(WEEKDAYS);
    for (const row of weekday.rows) {
      expect(asString(row.revenue)).toMatch(MONEY);
    }
    expect(weekday.rows.reduce((sum, row) => sum + asNumber(row.orders), 0)).toBe(180);
    expect(weekday.rows.reduce((sum, row) => sum + asNumber(row.units), 0)).toBe(1576);
  }, 120_000);

  it("compares every question in one snapshot and always reports the anomalies", async () => {
    for (const [index, question] of SALES_QUESTIONS.entries()) {
      const { output, text } = await parseCompare(demoToken, 40 + index, question);
      expect(output.anomalies, question).toEqual(EXPECTED_ANOMALIES);
      expect(output.differenceCount).toBe(output.differences.length);
      expect(output.differences.length).toBeLessThanOrEqual(50);
      expect(output.match).toBe(!DIFFERING_QUESTIONS.has(question));
      expect(text).toContain("Anomalies:");
      expect(text).toContain("Desk Organizer, Pen Cup");
      expect(text).toContain("Maya Patel");
      if (DIFFERING_QUESTIONS.has(question)) {
        expect(output.differenceCount, question).toBeGreaterThan(0);
        for (const difference of output.differences) {
          expect(difference.changedFields.length).toBeGreaterThan(0);
          expect(difference.flat === null && difference.normalized === null).toBe(false);
        }
        expect(text).toContain("differ in");
      } else {
        expect(output.match, question).toBe(true);
        expect(output.differences).toEqual([]);
        expect(text).toContain("match");
      }
    }

    const { output: topProducts } = await parseCompare(demoToken, 60, "top_products");
    expect(topProducts.flatRowCount).toBe(10);
    expect(topProducts.normalizedRowCount).toBe(10);
    expect(topProducts.differences.map((difference) => difference.key).sort()).toEqual([
      "Desk Organizer",
      "Felt Desk Pad",
    ]);
    const deskOrganizer = topProducts.differences.find(
      (difference) => difference.key === "Desk Organizer",
    );
    expect(deskOrganizer?.changedFields).toEqual(expect.arrayContaining(["units", "revenue"]));
    expect(deskOrganizer?.flat).toBeNull();
    expect(deskOrganizer?.normalized).toMatchObject({ units: 124, revenue: "2232.00" });
    const feltDeskPad = topProducts.differences.find(
      (difference) => difference.key === "Felt Desk Pad",
    );
    expect(feltDeskPad?.flat).toMatchObject({ units: 71, revenue: "2201.00" });
    expect(feltDeskPad?.normalized).toBeNull();

    const { output: byCity } = await parseCompare(demoToken, 61, "sales_by_city");
    expect(byCity.match).toBe(false);
    expect(byCity.differences.map((difference) => difference.key)).toEqual(["Denver"]);
    const denver = byCity.differences[0];
    expect(denver?.changedFields).toEqual(expect.arrayContaining(["orders", "units", "revenue"]));
    expect(asNumber(denver?.normalized?.orders)).toBe(asNumber(denver?.flat?.orders) + 2);
    expect(Number(denver?.normalized?.revenue)).toBeGreaterThan(Number(denver?.flat?.revenue));
    expect(JSON.stringify(byCity.anomalies.cityDrift)).toContain("Columbus");
    expect(JSON.stringify(byCity.anomalies.cityDrift)).toContain("Denver");
  }, 180_000);

  it("returns a successful empty result with a friendly summary for an empty company", async () => {
    const emptyCompany = await createTestAccessToken();

    const described = await callTool(emptyCompany.accessToken, 70, "describe_schema", {});
    expect(described.isError, textOf(described)).toBeUndefined();

    for (const [index, question] of SALES_QUESTIONS.entries()) {
      const result = await callTool(emptyCompany.accessToken, 71 + index, "answer_business_question", {
        question,
      });
      expect(result.isError, `${question}: ${textOf(result)}`).toBeUndefined();
      const output = answerOutputSchema.parse(result.structuredContent);
      expect(output.question).toBe(question);
      expect(output.rows).toEqual([]);
      expect(output.rowCount).toBe(0);
      expect(textOf(result)).toContain("No sales data yet");
    }

    const compared = await parseCompare(emptyCompany.accessToken, 90, "repeat_customer_rate");
    expect(compared.output).toMatchObject({
      question: "repeat_customer_rate",
      match: true,
      differenceCount: 0,
      flatRowCount: 0,
      normalizedRowCount: 0,
      differences: [],
    });
    expect(compared.output.anomalies).toEqual({
      unmatchedFlatProducts: [],
      unmatchedFlatProductsTotal: 0,
      cityDrift: [],
      cityDriftTotal: 0,
      totals: {
        flatLines: 0,
        normalizedLines: 0,
        flatOrders: 0,
        normalizedOrders: 0,
        flatUnits: 0,
        normalizedUnits: 0,
        flatRevenue: "0.00",
        normalizedRevenue: "0.00",
        reconciles: true,
      },
    });
    expect(compared.text).toContain("No sales data yet");
    expect(compared.text).toContain("Anomalies:");
  }, 180_000);

  it("rejects missing, unknown and extra tool arguments", async () => {
    const cases: Array<{ id: number; name: string; args: Record<string, unknown>; hint: string }> = [
      { id: 100, name: "answer_business_question", args: {}, hint: "question" },
      { id: 101, name: "answer_business_question", args: { question: "drop_tables" }, hint: "question" },
      {
        id: 102,
        name: "answer_business_question",
        args: { question: "monthly_revenue", sql: "SELECT 1" },
        hint: "sql",
      },
      { id: 103, name: "compare_designs", args: {}, hint: "question" },
      {
        id: 104,
        name: "compare_designs",
        args: { question: "top_products", includeRows: true },
        hint: "includerows",
      },
      {
        id: 105,
        name: "describe_schema",
        args: { table: "pg_catalog.pg_authid" },
        hint: "table",
      },
      {
        id: 106,
        name: "list_orders",
        args: { limit: 0 },
        hint: "limit",
      },
      {
        id: 107,
        name: "list_orders",
        args: { sql: "SELECT 1" },
        hint: "sql",
      },
      {
        id: 108,
        name: "list_orders",
        args: { fromDate: "2026-03-31", toDate: "2026-03-01" },
        hint: "todate",
      },
      {
        id: 109,
        name: "get_sales_summary",
        args: { groupBy: "week" },
        hint: "groupby",
      },
      {
        id: 110,
        name: "get_sales_summary",
        args: { groupBy: "month", limit: 5 },
        hint: "limit",
      },
    ];
    for (const testCase of cases) {
      const result = await callTool(demoToken, testCase.id, testCase.name, testCase.args);
      expect(result.isError, `${testCase.name} ${JSON.stringify(testCase.args)}`).toBe(true);
      expect(textOf(result).toLowerCase()).toContain(testCase.hint);
      expect(result.structuredContent).toBeUndefined();
    }
  });

  it("keeps database errors private and returns only a reference ID", () => {
    const logged: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
    const privateDetail = "connect ECONNREFUSED secret-host.neon.tech password=hunter2";
    const error = Object.assign(new Error(privateDetail), { code: "28P01" });

    const result: ToolResult = databaseToolError(
      "answer_business_question",
      "monthly_revenue",
      error,
      "The sales question could not be answered right now. Please try again.",
    );

    expect(result.isError).toBe(true);
    const text = textOf(result);
    expect(text).toContain("Reference ID:");
    expect(text).not.toContain("secret-host");
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("ECONNREFUSED");
    expect(logged).toHaveLength(1);
    expect(logged[0]).not.toContain("secret-host");
    expect(logged[0]).not.toContain("hunter2");
    expect(logged[0]).not.toContain("ECONNREFUSED");
    const parsed = JSON.parse(logged[0]!) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      event: "sales_tool_error",
      tool: "answer_business_question",
      operation: "monthly_revenue",
      errorName: "Error",
      sqlState: "28P01",
    });
    expect(typeof parsed.referenceId).toBe("string");
    expect(text).toContain(parsed.referenceId as string);
  });

  it("rejects an untrusted browser origin", async () => {
    const response = await postMcp(demoToken, 111, "tools/list", {}, "https://attacker.example");
    expect(response.status).toBe(403);
  });
});
