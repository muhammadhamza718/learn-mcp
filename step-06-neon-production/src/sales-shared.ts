import type { AuthInfo } from "@modelcontextprotocol/server";
import { z } from "zod";
import { identityFromAuthInfo } from "./request-identity";
import { toolError, type ToolErrorResult } from "./tool-result";

/** Shared read access check and SQL fragments for the sales reporting tools. */

/**
 * ISO date that PostgreSQL can cast to a DATE. Zod's ISO check accepts year
 * 0000, but PostgreSQL rejects it (SQLSTATE 22008), so years start at 0001.
 */
export const postgresDateSchema = z.iso.date().refine(
  (value) => value >= "0001-01-01",
  { message: "Date must be a calendar date from 0001-01-01 onward." },
);

export type SalesAccess =
  | { kind: "ok"; orgId: string }
  | { kind: "error"; result: ToolErrorResult };

export function salesAccess(authInfo: AuthInfo | undefined): SalesAccess {
  const identity = identityFromAuthInfo(authInfo);
  if (identity.role !== "member" && identity.role !== "admin") {
    return {
      kind: "error",
      result: toolError("The sales tools are available only to current company members."),
    };
  }
  return { kind: "ok", orgId: identity.orgId };
}

export interface DateRange {
  fromDate?: string;
  toDate?: string;
}

/** Returns a validation message when an inclusive date range is reversed. */
export function dateRangeIssue(range: DateRange): string | null {
  if (range.fromDate !== undefined && range.toDate !== undefined && range.fromDate > range.toDate) {
    return "toDate must be on or after fromDate.";
  }
  return null;
}

export interface SqlFilter {
  /** SQL predicates joined with AND, or an empty string when no filter applies. */
  sql: string;
  /** Values for the placeholders in `sql`, in parameter order. */
  params: string[];
}

/**
 * Builds optional inclusive date predicates. The first parameter is always
 * reserved for the company ID, so the first date placeholder defaults to $2.
 */
export function dateRangeFilter(
  dateColumn: string,
  range: DateRange | undefined,
  firstParameterIndex = 2,
): SqlFilter {
  const clauses: string[] = [];
  const params: string[] = [];
  if (range?.fromDate !== undefined) {
    params.push(range.fromDate);
    clauses.push(`${dateColumn} >= $${firstParameterIndex + params.length - 1}::date`);
  }
  if (range?.toDate !== undefined) {
    params.push(range.toDate);
    clauses.push(`${dateColumn} <= $${firstParameterIndex + params.length - 1}::date`);
  }
  return { sql: clauses.join(" AND "), params };
}

function dateFilterSql(filterSql: string | undefined): string {
  return filterSql ? `\n        AND ${filterSql}` : "";
}

function checkedLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error("A sales reporting query limit must be a positive integer.");
  }
  return limit;
}

export interface SummaryQueryOptions {
  /** Return at most this many groups; callers may ask for cap + 1 to detect more. */
  limit: number;
  /** Optional SQL predicates from dateRangeFilter, including their parameter placeholders. */
  dateFilter?: string;
}

/**
 * Monthly orders, units, revenue and average order value.
 * Returns the latest `limit` months, ordered chronologically.
 */
export function monthlyRevenueSql(options: SummaryQueryOptions): string {
  const limit = checkedLimit(options.limit);
  return `
      SELECT month, orders, units, revenue,
             average_order_value AS "averageOrderValue"
      FROM (
        SELECT to_char(o.order_date, 'YYYY-MM') AS month,
               count(DISTINCT o.order_id)::int AS orders,
               sum(oi.quantity)::int AS units,
               round(sum(oi.unit_price * oi.quantity), 2)::text AS revenue,
               round(
                 sum(oi.unit_price * oi.quantity) / NULLIF(count(DISTINCT o.order_id), 0),
                 2
               )::text AS average_order_value
        FROM public.orders o
        JOIN public.order_items oi
          ON oi.org_id = o.org_id AND oi.order_id = o.order_id
        WHERE o.org_id = $1${dateFilterSql(options.dateFilter)}
        GROUP BY 1
        ORDER BY 1 DESC
        LIMIT ${limit}
      ) recent
      ORDER BY month ASC`;
}

/** Top products by revenue, with units sold and a deterministic name tie-break. */
export function topProductsSql(options: SummaryQueryOptions): string {
  const limit = checkedLimit(options.limit);
  return `
      SELECT p.product_name AS "productName",
             sum(oi.quantity)::int AS units,
             round(sum(oi.unit_price * oi.quantity), 2)::text AS revenue
      FROM public.order_items oi
      JOIN public.orders o
        ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      JOIN public.products p
        ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      WHERE o.org_id = $1${dateFilterSql(options.dateFilter)}
      GROUP BY p.product_name
      ORDER BY sum(oi.unit_price * oi.quantity) DESC, p.product_name ASC
      LIMIT ${limit}`;
}

/** Top customers by revenue, with orders, units and an email tie-break. */
export function bestCustomersSql(options: SummaryQueryOptions): string {
  const limit = checkedLimit(options.limit);
  return `
      SELECT c.customer_name AS "customerName",
             c.customer_email AS "customerEmail",
             count(DISTINCT o.order_id)::int AS orders,
             sum(oi.quantity)::int AS units,
             round(sum(oi.unit_price * oi.quantity), 2)::text AS revenue
      FROM public.orders o
      JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      JOIN public.customers c
        ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      WHERE o.org_id = $1${dateFilterSql(options.dateFilter)}
      GROUP BY c.customer_name, c.customer_email
      ORDER BY sum(oi.unit_price * oi.quantity) DESC, c.customer_email ASC
      LIMIT ${limit}`;
}

/**
 * Overall totals for the same filtered orders used by the grouped summaries.
 * Orders without line items are excluded, matching the existing sales queries.
 */
export function salesTotalsSql(options: { dateFilter?: string } = {}): string {
  return `
      SELECT count(DISTINCT o.order_id)::int AS orders,
             coalesce(sum(oi.quantity), 0)::int AS units,
             CASE WHEN sum(oi.unit_price * oi.quantity) IS NULL THEN '0.00'
                  ELSE round(sum(oi.unit_price * oi.quantity), 2)::text END AS revenue
      FROM public.orders o
      JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1${dateFilterSql(options.dateFilter)}`;
}

export function escapeCell(value: unknown): string {
  if (value === null || value === undefined) return "n/a";
  return String(value).replaceAll("|", "\\|").replaceAll("\n", " ");
}

export function markdownTable(
  columns: readonly string[],
  rows: ReadonlyArray<Record<string, unknown>>,
): string {
  const header = `| ${columns.join(" | ")} |`;
  const divider = `| ${columns.map(() => "---").join(" | ")} |`;
  const body = rows.map(
    (row) => `| ${columns.map((column) => escapeCell(row[column])).join(" | ")} |`,
  );
  return [header, divider, ...body].join("\n");
}
