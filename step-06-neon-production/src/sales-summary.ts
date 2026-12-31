import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "./db";
import {
  bestCustomersSql,
  dateRangeFilter,
  dateRangeIssue,
  markdownTable,
  monthlyRevenueSql,
  postgresDateSchema,
  salesAccess,
  salesTotalsSql,
  topProductsSql,
} from "./sales-shared";
import { databaseToolError } from "./tool-result";

const MONTH_LIMIT = 12;
const PRODUCT_LIMIT = 10;
const CUSTOMER_LIMIT = 10;
const MONEY_PATTERN = /^\d+\.\d{2}$/u;
const MONTH_PATTERN = /^\d{4}-\d{2}$/u;

const moneyStringSchema = z.string().regex(MONEY_PATTERN);
const countSchema = z.number().int().nonnegative();

const summaryTotalsSchema = z.object({
  orders: countSchema,
  units: countSchema,
  revenue: moneyStringSchema,
});
type SummaryTotals = z.infer<typeof summaryTotalsSchema>;

const monthlySummaryRowSchema = z.object({
  month: z.string().regex(MONTH_PATTERN),
  orders: countSchema,
  units: countSchema,
  revenue: moneyStringSchema,
  averageOrderValue: moneyStringSchema,
});
const productSummaryRowSchema = z.object({
  productName: z.string().min(1),
  units: countSchema,
  revenue: moneyStringSchema,
});
const customerSummaryRowSchema = z.object({
  customerName: z.string().min(1),
  customerEmail: z.string().min(1),
  orders: countSchema,
  units: countSchema,
  revenue: moneyStringSchema,
});

const summaryOutputBase = {
  rowCount: countSchema,
  hasMore: z.boolean(),
  totals: summaryTotalsSchema,
};

const monthlySummaryOutputSchema = z.object({
  groupBy: z.literal("month"),
  rows: z.array(monthlySummaryRowSchema).max(MONTH_LIMIT),
  ...summaryOutputBase,
});
const productSummaryOutputSchema = z.object({
  groupBy: z.literal("product"),
  rows: z.array(productSummaryRowSchema).max(PRODUCT_LIMIT),
  ...summaryOutputBase,
});
const customerSummaryOutputSchema = z.object({
  groupBy: z.literal("customer"),
  rows: z.array(customerSummaryRowSchema).max(CUSTOMER_LIMIT),
  ...summaryOutputBase,
});
const salesSummaryOutputSchema = z.discriminatedUnion("groupBy", [
  monthlySummaryOutputSchema,
  productSummaryOutputSchema,
  customerSummaryOutputSchema,
]);
type SalesSummaryOutput = z.infer<typeof salesSummaryOutputSchema>;

const getSalesSummaryInputSchema = z
  .strictObject({
    groupBy: z.enum(["month", "product", "customer"]),
    fromDate: postgresDateSchema.optional(),
    toDate: postgresDateSchema.optional(),
  })
  .superRefine((value, ctx) => {
    const issue = dateRangeIssue(value);
    if (issue) ctx.addIssue({ code: "custom", path: ["toDate"], message: issue });
  });
type GetSalesSummaryInput = z.infer<typeof getSalesSummaryInputSchema>;

const MONTHLY_COLUMNS = [
  "month",
  "orders",
  "units",
  "revenue",
  "averageOrderValue",
] as const;
const PRODUCT_COLUMNS = ["productName", "units", "revenue"] as const;
const CUSTOMER_COLUMNS = [
  "customerName",
  "customerEmail",
  "orders",
  "units",
  "revenue",
] as const;

function describeRange(input: GetSalesSummaryInput): string {
  if (input.fromDate !== undefined && input.toDate !== undefined) {
    return ` from ${input.fromDate} through ${input.toDate} (inclusive)`;
  }
  if (input.fromDate !== undefined) return ` from ${input.fromDate} onward`;
  if (input.toDate !== undefined) return ` through ${input.toDate}`;
  return "";
}

function summaryRowsText(output: SalesSummaryOutput): {
  columns: readonly string[];
  rows: ReadonlyArray<Record<string, unknown>>;
} {
  switch (output.groupBy) {
    case "month":
      return { columns: MONTHLY_COLUMNS, rows: output.rows };
    case "product":
      return { columns: PRODUCT_COLUMNS, rows: output.rows };
    case "customer":
      return { columns: CUSTOMER_COLUMNS, rows: output.rows };
  }
}

function summaryText(output: SalesSummaryOutput, input: GetSalesSummaryInput): string {
  const range = describeRange(input);
  const lines: string[] = [];
  if (output.rows.length === 0) {
    lines.push(`No sales data for your company${range}.`);
  } else {
    const table = summaryRowsText(output);
    lines.push(
      `Sales summary by ${output.groupBy}${range}:`,
      "",
      markdownTable(table.columns, table.rows),
    );
  }
  lines.push(
    "",
    `Totals over the full filtered range${output.hasMore ? " (including rows beyond the cap)" : ""}: ` +
      `${output.totals.orders} orders, ${output.totals.units} units, revenue ${output.totals.revenue}.`,
  );
  if (output.hasMore) {
    const cap =
      output.groupBy === "month"
        ? `the latest ${MONTH_LIMIT} months`
        : output.groupBy === "product"
          ? `the top ${PRODUCT_LIMIT} products by revenue`
          : `the top ${CUSTOMER_LIMIT} customers by revenue`;
    lines.push(
      `Showing ${cap}; totals cover the full filtered range, not only the rows shown.`,
    );
  }
  lines.push(`${output.rowCount} row${output.rowCount === 1 ? "" : "s"} shown.`);
  return lines.join("\n");
}

/** Registers the read-only grouped sales summary tool. */
export function registerSalesSummaryTool(server: McpServer): void {
  server.registerTool(
    "get_sales_summary",
    {
      title: "Get a sales summary by month, product or customer",
      description: [
        "Summarize sales for the signed-in user's company from the normalized Neon tables in one read-only snapshot.",
        "Choose groupBy: month (latest 12 months in chronological order with orders, units, revenue and averageOrderValue), product (top 10 products by revenue with units), or customer (top 10 customers by revenue with orders and units).",
        "Optionally filter with inclusive fromDate and toDate as YYYY-MM-DD. totals ({orders, units, revenue}) always cover the full filtered range, even when hasMore is true, so use totals rather than adding capped rows.",
        "Orders without line items are excluded from sales totals and groups. This tool never accepts SQL.",
      ].join(" "),
      inputSchema: getSalesSummaryInputSchema,
      outputSchema: salesSummaryOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, ctx) => {
      const access = salesAccess(ctx.http?.authInfo);
      if (access.kind === "error") return access.result;

      const dateFilter = dateRangeFilter("o.order_date", args);
      const sqlDateFilter = dateFilter.sql || undefined;
      const params: unknown[] = [access.orgId, ...dateFilter.params];

      const groupedSql =
        args.groupBy === "month"
          ? monthlyRevenueSql({ limit: MONTH_LIMIT + 1, dateFilter: sqlDateFilter })
          : args.groupBy === "product"
            ? topProductsSql({ limit: PRODUCT_LIMIT + 1, dateFilter: sqlDateFilter })
            : bestCustomersSql({ limit: CUSTOMER_LIMIT + 1, dateFilter: sqlDateFilter });

      try {
        const raw = await forTenant(
          access.orgId,
          env.HYPERDRIVE.connectionString,
          async (client) => {
            const grouped = await client.query(groupedSql, params);
            const totals = await client.query(salesTotalsSql({ dateFilter: sqlDateFilter }), params);
            return { grouped: grouped.rows, totals: totals.rows };
          },
          { readOnly: true },
        );
        if (raw.totals.length !== 1) {
          throw new Error("The sales totals query returned an unexpected row count.");
        }
        const totals: SummaryTotals = summaryTotalsSchema.parse(raw.totals[0]);

        let output: SalesSummaryOutput;
        if (args.groupBy === "month") {
          const parsed = monthlySummaryRowSchema.array().parse(raw.grouped);
          const hasMore = parsed.length > MONTH_LIMIT;
          const rows = hasMore ? parsed.slice(parsed.length - MONTH_LIMIT) : parsed;
          output = salesSummaryOutputSchema.parse({
            groupBy: "month",
            rows,
            rowCount: rows.length,
            hasMore,
            totals,
          });
        } else if (args.groupBy === "product") {
          const parsed = productSummaryRowSchema.array().parse(raw.grouped);
          const hasMore = parsed.length > PRODUCT_LIMIT;
          const rows = parsed.slice(0, PRODUCT_LIMIT);
          output = salesSummaryOutputSchema.parse({
            groupBy: "product",
            rows,
            rowCount: rows.length,
            hasMore,
            totals,
          });
        } else {
          const parsed = customerSummaryRowSchema.array().parse(raw.grouped);
          const hasMore = parsed.length > CUSTOMER_LIMIT;
          const rows = parsed.slice(0, CUSTOMER_LIMIT);
          output = salesSummaryOutputSchema.parse({
            groupBy: "customer",
            rows,
            rowCount: rows.length,
            hasMore,
            totals,
          });
        }

        return {
          content: [{ type: "text", text: summaryText(output, args) }],
          structuredContent: output,
        };
      } catch (error) {
        return databaseToolError(
          "get_sales_summary",
          args.groupBy,
          error,
          "The sales summary could not be completed right now. Please try again.",
        );
      }
    },
  );
}
