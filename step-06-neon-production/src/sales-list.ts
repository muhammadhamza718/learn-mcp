import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "./db";
import {
  dateRangeFilter,
  dateRangeIssue,
  markdownTable,
  postgresDateSchema,
  salesAccess,
} from "./sales-shared";
import { databaseToolError, toolError } from "./tool-result";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const MAX_CURSOR_LENGTH = 4096;
const MONEY_PATTERN = /^\d+\.\d{2}$/u;
const CURSOR_VERSION = 1;

const listOrderRowSchema = z.object({
  orderId: z.string().min(1),
  orderDate: postgresDateSchema,
  customerName: z.string().min(1),
  customerEmail: z.string().min(1),
  units: z.number().int().nonnegative(),
  revenue: z.string().regex(MONEY_PATTERN),
  lineCount: z.number().int().nonnegative(),
});
type ListOrderRow = z.infer<typeof listOrderRowSchema>;

const listOrdersOutputSchema = z.object({
  orders: z.array(listOrderRowSchema).max(MAX_LIMIT),
  rowCount: z.number().int().nonnegative().max(MAX_LIMIT),
  hasMore: z.boolean(),
  nextCursor: z.string().min(1).nullable(),
});
type ListOrdersOutput = z.infer<typeof listOrdersOutputSchema>;

const listOrdersInputSchema = z
  .strictObject({
    fromDate: postgresDateSchema.optional(),
    toDate: postgresDateSchema.optional(),
    customer: z.string().trim().min(1).max(200).optional(),
    product: z.string().trim().min(1).max(200).optional(),
    limit: z.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
    cursor: z.string().min(1).max(MAX_CURSOR_LENGTH).optional(),
  })
  .superRefine((value, ctx) => {
    const issue = dateRangeIssue(value);
    if (issue) ctx.addIssue({ code: "custom", path: ["toDate"], message: issue });
  });
type ListOrdersInput = z.infer<typeof listOrdersInputSchema>;

const cursorPayloadSchema = z.strictObject({
  v: z.literal(CURSOR_VERSION),
  d: postgresDateSchema,
  i: z.string().min(1),
  f: z.string().regex(/^[0-9a-f]{64}$/u),
});
type CursorPayload = z.infer<typeof cursorPayloadSchema>;

const LIST_ORDER_COLUMNS = [
  "orderId",
  "orderDate",
  "customerName",
  "customerEmail",
  "units",
  "revenue",
  "lineCount",
] as const;

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

function encodeCursor(payload: CursorPayload): string {
  return encodeBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
}

function decodeCursor(token: string): CursorPayload | null {
  if (!/^[A-Za-z0-9_-]+$/u.test(token) || token.length % 4 === 1) return null;
  const standard = token.replace(/-/gu, "+").replace(/_/gu, "/");
  const padded = standard + "=".repeat((4 - (standard.length % 4)) % 4);
  let parsed: unknown;
  try {
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const json = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    parsed = JSON.parse(json) as unknown;
  } catch {
    return null;
  }
  const result = cursorPayloadSchema.safeParse(parsed);
  return result.success ? result.data : null;
}

/**
 * Binds a cursor to the authenticated company and the effective filters, so a
 * page can change limit but cannot be replayed under different filters or by
 * another company. The token never supplies the company to the SQL query.
 */
async function filterFingerprint(orgId: string, input: ListOrdersInput): Promise<string> {
  const canonical = JSON.stringify({
    tool: "list_orders",
    v: CURSOR_VERSION,
    orgId,
    fromDate: input.fromDate ?? null,
    toDate: input.toDate ?? null,
    customer: input.customer ?? null,
    product: input.product ?? null,
  });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export function buildListOrdersQuery(
  orgId: string,
  input: ListOrdersInput,
  cursor: CursorPayload | undefined,
): { text: string; params: unknown[] } {
  const dateFilter = dateRangeFilter("o.order_date", input);
  const params: unknown[] = [orgId, ...dateFilter.params];
  const clauses = ["o.org_id = $1"];
  if (dateFilter.sql) clauses.push(`(${dateFilter.sql})`);

  if (input.customer !== undefined) {
    params.push(input.customer);
    const placeholder = `$${params.length}`;
    clauses.push(
      `(lower(c.customer_name) = lower(${placeholder}::text)` +
        ` OR lower(c.customer_email) = lower(${placeholder}::text))`,
    );
  }

  if (input.product !== undefined) {
    params.push(input.product);
    const placeholder = `$${params.length}`;
    // EXISTS keeps an order once even when case-variant product rows match,
    // and the outer join later still totals every line in that order.
    clauses.push(
      `EXISTS (
        SELECT 1
        FROM public.order_items oi_filter
        JOIN public.products p_filter
          ON p_filter.org_id = oi_filter.org_id
         AND p_filter.product_id = oi_filter.product_id
        WHERE oi_filter.org_id = o.org_id
          AND oi_filter.order_id = o.order_id
          AND lower(p_filter.product_name) = lower(${placeholder}::text)
      )`,
    );
  }

  if (cursor) {
    params.push(cursor.d);
    const datePlaceholder = `$${params.length}`;
    params.push(cursor.i);
    const idPlaceholder = `$${params.length}`;
    clauses.push(
      `(o.order_date, o.order_id) < (${datePlaceholder}::date, ${idPlaceholder}::text)`,
    );
  }

  params.push(input.limit + 1);
  const limitPlaceholder = `$${params.length}`;

  const text = `
    SELECT o.order_id AS "orderId",
           o.order_date::text AS "orderDate",
           c.customer_name AS "customerName",
           c.customer_email AS "customerEmail",
           coalesce(sum(oi.quantity), 0)::int AS units,
           CASE
             WHEN sum(oi.unit_price * oi.quantity) IS NULL THEN '0.00'
             ELSE round(sum(oi.unit_price * oi.quantity), 2)::text
           END AS revenue,
           count(oi.product_id)::int AS "lineCount"
    FROM public.orders o
    JOIN public.customers c
      ON c.org_id = o.org_id
     AND c.customer_id = o.customer_id
    LEFT JOIN public.order_items oi
      ON oi.org_id = o.org_id
     AND oi.order_id = o.order_id
    WHERE ${clauses.join("\n      AND ")}
    GROUP BY o.org_id, o.order_id, o.order_date, c.customer_name, c.customer_email
    ORDER BY o.order_date DESC, o.order_id DESC
    LIMIT ${limitPlaceholder}`;
  return { text, params };
}

function listOrdersText(output: ListOrdersOutput, input: ListOrdersInput): string {
  const lines: string[] = [];
  if (output.orders.length === 0) {
    lines.push("No orders match these filters for your company.");
  } else {
    lines.push(
      `Orders (${output.rowCount} shown, newest first by order date then order ID):`,
      "",
      markdownTable(LIST_ORDER_COLUMNS, output.orders),
    );
    if (input.product !== undefined) {
      lines.push(
        "",
        "Product filtering selects whole orders; units and revenue cover every line in each order.",
      );
    }
  }
  if (output.hasMore && output.nextCursor) {
    lines.push(
      "",
      "More orders are available. Call list_orders again with the same filters and this cursor:",
      output.nextCursor,
    );
  }
  return lines.join("\n");
}

/** Registers the read-only paginated order list tool. */
export function registerListOrdersTool(server: McpServer): void {
  server.registerTool(
    "list_orders",
    {
      title: "List orders with filters and cursor pagination",
      description:
        "List orders for the signed-in user's company from the normalized Neon tables, newest first by order date and then order ID. Returns one compact row per order (id, date, customer name and email, units, revenue and line count), never nested line items. Optional filters combine with AND: inclusive fromDate and toDate as YYYY-MM-DD, customer (exact case-insensitive match on customer name or email), and product (exact case-insensitive match on a product name; selects orders containing that product, while units and revenue still total every line in the whole order). Use limit from 1 to 50 (default 20). To get the next page, pass the nextCursor from the previous response with the same filters; limit may change between pages. An invalid, mismatched or cross-company cursor is rejected. This tool never accepts SQL.",
      inputSchema: listOrdersInputSchema,
      outputSchema: listOrdersOutputSchema,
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

      let cursor: CursorPayload | undefined;
      if (args.cursor !== undefined) {
        const decoded = decodeCursor(args.cursor);
        if (!decoded) {
          return toolError(
            "The pagination cursor is not valid. Omit cursor to start again, or pass the nextCursor from the previous response.",
          );
        }
        cursor = decoded;
      }

      const fingerprint = await filterFingerprint(access.orgId, args);
      if (cursor && cursor.f !== fingerprint) {
        return toolError(
          "The pagination cursor does not match this company and these filters. Omit cursor to start again, or keep the filters unchanged when paging.",
        );
      }

      const query = buildListOrdersQuery(access.orgId, args, cursor);
      try {
        const rawRows = await forTenant(
          access.orgId,
          env.HYPERDRIVE.connectionString,
          async (client) => (await client.query(query.text, query.params)).rows,
          { readOnly: true },
        );
        const fetched = z.array(listOrderRowSchema).parse(rawRows);
        const hasMore = fetched.length > args.limit;
        const orders = hasMore ? fetched.slice(0, args.limit) : fetched;
        const last: ListOrderRow | undefined = orders.at(-1);
        if (hasMore && !last) {
          throw new Error("The order list query returned an inconsistent page.");
        }
        const nextCursor =
          hasMore && last
            ? encodeCursor({
                v: CURSOR_VERSION,
                d: last.orderDate,
                i: last.orderId,
                f: fingerprint,
              })
            : null;
        const output = listOrdersOutputSchema.parse({
          orders,
          rowCount: orders.length,
          hasMore,
          nextCursor,
        });
        return {
          content: [{ type: "text", text: listOrdersText(output, args) }],
          structuredContent: output,
        };
      } catch (error) {
        return databaseToolError(
          "list_orders",
          "list_orders",
          error,
          "The orders could not be listed right now. Please try again.",
        );
      }
    },
  );
}
