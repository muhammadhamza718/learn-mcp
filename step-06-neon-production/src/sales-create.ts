import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "./db";
import { markdownTable, postgresDateSchema, salesAccess } from "./sales-shared";
import { databaseToolError, toolError } from "./tool-result";

const MAX_ITEMS = 50;
const MAX_ORDER_ID_LENGTH = 64;
const MAX_PRODUCT_NAME_LENGTH = 200;
const MAX_QUANTITY = 10_000;
const ORDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/u;
const MONEY_PATTERN = /^\d+\.\d{2}$/u;
const ID_PATTERN = /^\d+$/u;

const moneyStringSchema = z.string().regex(MONEY_PATTERN);
const databaseIdSchema = z.string().regex(ID_PATTERN);

const orderIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_ORDER_ID_LENGTH)
  .regex(
    ORDER_ID_PATTERN,
    "orderId must start with a letter or digit and contain only letters, digits, '.', '_', '/' or '-'.",
  );

const customerEmailSchema = z.string().trim().max(254).pipe(z.email());

const createOrderItemInputSchema = z.strictObject({
  productName: z.string().trim().min(1).max(MAX_PRODUCT_NAME_LENGTH),
  quantity: z.number().int().min(1).max(MAX_QUANTITY),
});

const createOrderInputSchema = z.strictObject({
  orderId: orderIdSchema,
  orderDate: postgresDateSchema,
  customerEmail: customerEmailSchema,
  items: z.array(createOrderItemInputSchema).min(1).max(MAX_ITEMS),
});
type CreateOrderInput = z.infer<typeof createOrderInputSchema>;

const customerRowSchema = z.object({
  customerId: databaseIdSchema,
  customerName: z.string().min(1),
  customerEmail: z.string().min(1),
});
type CustomerRow = z.infer<typeof customerRowSchema>;

const productCandidateSchema = z.object({
  requestedName: z.string().min(1),
  productId: databaseIdSchema,
  productName: z.string().min(1),
});
type ProductCandidate = z.infer<typeof productCandidateSchema>;

const insertedOrderRowSchema = z.object({
  orderId: z.string().min(1),
  orderDate: postgresDateSchema,
  customerId: databaseIdSchema,
});

const storedOrderItemRowSchema = z.object({
  productId: databaseIdSchema,
  productName: z.string().min(1),
  quantity: z.number().int().positive(),
  unitPrice: moneyStringSchema,
  lineTotal: moneyStringSchema,
});
type StoredOrderItemRow = z.infer<typeof storedOrderItemRowSchema>;

const orderTotalsRowSchema = z.object({
  totalUnits: z.number().int().nonnegative(),
  totalAmount: moneyStringSchema,
});

const createdOrderItemSchema = z.object({
  productName: z.string().min(1),
  quantity: z.number().int().positive(),
  unitPrice: moneyStringSchema,
  lineTotal: moneyStringSchema,
});

const createOrderOutputSchema = z.object({
  orderId: z.string().min(1),
  orderDate: postgresDateSchema,
  customerName: z.string().min(1),
  customerEmail: z.string().min(1),
  items: z.array(createdOrderItemSchema).min(1).max(MAX_ITEMS),
  totalUnits: z.number().int().positive(),
  totalAmount: moneyStringSchema,
});
type CreateOrderOutput = z.infer<typeof createOrderOutputSchema>;

const CREATED_ITEM_COLUMNS = [
  "productName",
  "quantity",
  "unitPrice",
  "lineTotal",
] as const;

/** Exported so the query-shape check can verify its org_id filter. */
export const CREATE_ORDER_CUSTOMER_SQL = `
  SELECT customer_id::text AS "customerId",
         customer_name AS "customerName",
         customer_email AS "customerEmail"
  FROM public.customers
  WHERE org_id = $1
    AND lower(customer_email) = lower($2)`;

/** Exported so the query-shape check can verify its org_id filter. */
export const CREATE_ORDER_PRODUCTS_SQL = `
  SELECT input.requested_name AS "requestedName",
         p.product_id::text AS "productId",
         p.product_name AS "productName"
  FROM unnest($2::text[]) AS input(requested_name)
  JOIN public.products p
    ON p.org_id = $1
   AND lower(p.product_name) = lower(input.requested_name)
  ORDER BY input.requested_name, p.product_id
  FOR SHARE OF p`;

/** Exported so the query-shape check can verify its org_id filter. */
export const CREATE_ORDER_STORED_ITEMS_SQL = `
  SELECT oi.product_id::text AS "productId",
         p.product_name AS "productName",
         oi.quantity,
         oi.unit_price::text AS "unitPrice",
         round(oi.unit_price * oi.quantity, 2)::text AS "lineTotal"
  FROM public.order_items oi
  JOIN public.products p
    ON p.org_id = oi.org_id
   AND p.product_id = oi.product_id
  WHERE oi.org_id = $1
    AND oi.order_id = $2`;

/** Exported so the query-shape check can verify its org_id filter. */
export const CREATE_ORDER_TOTALS_SQL = `
  SELECT coalesce(sum(oi.quantity), 0)::int AS "totalUnits",
         CASE
           WHEN sum(oi.unit_price * oi.quantity) IS NULL THEN '0.00'
           ELSE round(sum(oi.unit_price * oi.quantity), 2)::text
         END AS "totalAmount"
  FROM public.order_items oi
  WHERE oi.org_id = $1
    AND oi.order_id = $2`;

/** An expected input or business-rule failure whose message is safe to show. */
class CreateOrderInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CreateOrderInputError";
  }
}

function constraintNameOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("constraint" in error)) {
    return undefined;
  }
  return typeof error.constraint === "string" ? error.constraint : undefined;
}

function sqlStateOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  return typeof error.code === "string" ? error.code : undefined;
}

interface ResolvedItem {
  productId: string;
  productName: string;
  quantity: number;
}

function resolveProducts(
  input: CreateOrderInput,
  candidates: ProductCandidate[],
): ResolvedItem[] {
  const byRequestedName = new Map<string, ProductCandidate[]>();
  for (const candidate of candidates) {
    const group = byRequestedName.get(candidate.requestedName) ?? [];
    group.push(candidate);
    byRequestedName.set(candidate.requestedName, group);
  }

  const missing = new Set<string>();
  const resolved: ResolvedItem[] = [];
  const seenProductIds = new Set<string>();

  for (const item of input.items) {
    const matches = byRequestedName.get(item.productName) ?? [];
    const exact = matches.filter((candidate) => candidate.productName === item.productName);
    let selected: ProductCandidate | undefined;

    if (exact.length === 1) {
      selected = exact[0];
    } else if (matches.length === 1) {
      selected = matches[0];
    } else if (matches.length === 0) {
      missing.add(item.productName);
      continue;
    } else {
      const names = matches.map((candidate) => `"${candidate.productName}"`).join(", ");
      throw new CreateOrderInputError(
        `Product name "${item.productName}" matches more than one product in your company: ${names}. Use the exact product name.`,
      );
    }

    if (!selected) {
      throw new Error("Product resolution returned no selection for an existing match.");
    }
    if (seenProductIds.has(selected.productId)) {
      throw new CreateOrderInputError(
        `The order lists product "${selected.productName}" more than once. Combine its quantities into one line.`,
      );
    }
    seenProductIds.add(selected.productId);
    resolved.push({
      productId: selected.productId,
      productName: selected.productName,
      quantity: item.quantity,
    });
  }

  if (missing.size > 0) {
    const names = [...missing].map((name) => `"${name}"`).join(", ");
    throw new CreateOrderInputError(
      `No product with this exact or case-insensitive name exists in your company: ${names}. Check the product names and try again.`,
    );
  }

  return resolved;
}

function createOrderText(output: CreateOrderOutput): string {
  return [
    `Created order ${output.orderId} on ${output.orderDate} for ${output.customerName} ` +
      `(${output.customerEmail}) in your company.`,
    "",
    markdownTable(CREATED_ITEM_COLUMNS, output.items),
    "",
    `Total: ${output.totalUnits} unit${output.totalUnits === 1 ? "" : "s"}, ${output.totalAmount}. ` +
      "Unit prices were copied from the product catalog.",
  ].join("\n");
}

/** Registers the transactional sales order write tool. */
export function registerCreateOrderTool(server: McpServer): void {
  server.registerTool(
    "create_order",
    {
      title: "Create an order and its line items",
      description:
        "Create one sales order for the signed-in user's company in a single transaction. The customer must already exist in the company and is matched case-insensitively by email. Each item names an existing product; names are matched exactly first, then case-insensitively when that match is unambiguous, and quantities must be whole numbers from 1 to 10,000. The server copies the current product price from the catalog into each line, so never supply a price or total; orders cannot contain the same product twice. Each orderId must be unique within the company: a duplicate is rejected rather than overwriting or returning the existing order. Strict input validation rejects unknown fields, including orgId, customerId, unitPrice and SQL. Returns the saved order with catalog unit prices, line totals, total units and total amount. Use this tool when the user asks to record, create or save a new order.",
      inputSchema: createOrderInputSchema,
      outputSchema: createOrderOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, ctx) => {
      const access = salesAccess(ctx.http?.authInfo);
      if (access.kind === "error") return access.result;

      try {
        const output = await forTenant(
          access.orgId,
          env.HYPERDRIVE.connectionString,
          async (client) => {
            const customerResult = await client.query(
              CREATE_ORDER_CUSTOMER_SQL,
              [access.orgId, args.customerEmail],
            );
            if (customerResult.rows.length === 0) {
              throw new CreateOrderInputError(
                `No customer with email "${args.customerEmail}" exists in your company. Check the email or use an existing customer.`,
              );
            }
            if (customerResult.rows.length > 1) {
              throw new Error("The customer email lookup returned more than one row.");
            }
            const customer = customerRowSchema.parse(customerResult.rows[0]);

            const requestedNames = [...new Set(args.items.map((item) => item.productName))];
            const productResult = await client.query(
              CREATE_ORDER_PRODUCTS_SQL,
              [access.orgId, requestedNames],
            );
            const candidates = z.array(productCandidateSchema).parse(productResult.rows);
            const resolvedItems = resolveProducts(args, candidates);

            let savedOrder: z.infer<typeof insertedOrderRowSchema>;
            try {
              const insertedOrder = await client.query(
                `INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
                 VALUES ($1, $2, $3::date, $4::bigint)
                 RETURNING order_id AS "orderId",
                           order_date::text AS "orderDate",
                           customer_id::text AS "customerId"`,
                [access.orgId, args.orderId, args.orderDate, customer.customerId],
              );
              if (insertedOrder.rows.length !== 1) {
                throw new Error("The order insert returned an unexpected row count.");
              }
              savedOrder = insertedOrderRowSchema.parse(insertedOrder.rows[0]);
              if (
                savedOrder.orderId !== args.orderId ||
                savedOrder.customerId !== customer.customerId
              ) {
                throw new Error("The saved order does not match the requested order.");
              }
            } catch (error) {
              if (
                sqlStateOf(error) === "23505" &&
                constraintNameOf(error) === "orders_pkey"
              ) {
                throw new CreateOrderInputError(
                  `Order "${args.orderId}" already exists in your company. Use a different order ID or check the existing order.`,
                );
              }
              throw error;
            }

            const insertedItems = await client.query(
              `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
               SELECT $1, $2, input.product_id, input.quantity, p.unit_price
               FROM unnest($3::bigint[], $4::integer[]) AS input(product_id, quantity)
               JOIN public.products p
                 ON p.org_id = $1
                AND p.product_id = input.product_id
               RETURNING product_id::text AS "productId"`,
              [
                access.orgId,
                args.orderId,
                resolvedItems.map((item) => item.productId),
                resolvedItems.map((item) => item.quantity),
              ],
            );
            if (insertedItems.rowCount !== resolvedItems.length) {
              throw new Error("Not every requested order item was inserted.");
            }

            const storedItemsResult = await client.query(
              CREATE_ORDER_STORED_ITEMS_SQL,
              [access.orgId, args.orderId],
            );
            const storedItems = z
              .array(storedOrderItemRowSchema)
              .parse(storedItemsResult.rows);
            if (storedItems.length !== resolvedItems.length) {
              throw new Error("The saved order items do not match the requested item count.");
            }
            const storedByProductId = new Map<string, StoredOrderItemRow>(
              storedItems.map((item) => [item.productId, item]),
            );

            const outputItems = resolvedItems.map((item) => {
              const stored = storedByProductId.get(item.productId);
              if (!stored || stored.quantity !== item.quantity) {
                throw new Error("A saved order item does not match the requested product or quantity.");
              }
              return {
                productName: stored.productName,
                quantity: stored.quantity,
                unitPrice: stored.unitPrice,
                lineTotal: stored.lineTotal,
              };
            });

            const totalsResult = await client.query(
              CREATE_ORDER_TOTALS_SQL,
              [access.orgId, args.orderId],
            );
            if (totalsResult.rows.length !== 1) {
              throw new Error("The order totals query returned an unexpected row count.");
            }
            const totals = orderTotalsRowSchema.parse(totalsResult.rows[0]);

            return createOrderOutputSchema.parse({
              orderId: savedOrder.orderId,
              orderDate: savedOrder.orderDate,
              customerName: customer.customerName,
              customerEmail: customer.customerEmail,
              items: outputItems,
              totalUnits: totals.totalUnits,
              totalAmount: totals.totalAmount,
            });
          },
        );

        return {
          content: [{ type: "text", text: createOrderText(output) }],
          structuredContent: output,
        };
      } catch (error) {
        if (error instanceof CreateOrderInputError) return toolError(error.message);
        return databaseToolError(
          "create_order",
          "create_order",
          error,
          "The order could not be created right now. Please try again.",
        );
      }
    },
  );
}
