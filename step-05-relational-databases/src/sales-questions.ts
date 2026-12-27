import { z } from "zod";

/**
 * The only ten questions the sales tools can answer. Each has one fixed,
 * reviewed query for the normalized tables and one for the flat spreadsheet.
 * Both are always scoped by org_id = $1; the question name never becomes SQL.
 */
export const SALES_QUESTIONS = [
  "monthly_revenue",
  "monthly_growth",
  "top_products",
  "top_categories",
  "best_customers",
  "top_customers_by_month",
  "sales_by_city",
  "largest_orders",
  "repeat_customer_rate",
  "sales_by_weekday",
] as const;

export const salesQuestionSchema = z.enum(SALES_QUESTIONS);
export type SalesQuestion = z.infer<typeof salesQuestionSchema>;

export interface SalesQuestionDefinition {
  question: SalesQuestion;
  summary: string;
  columns: readonly string[];
  /** Columns that identify a row when flat and normalized results are compared. */
  keyColumns: readonly string[];
  normalizedSql: string;
  flatSql: string;
}

const monthlyRevenueColumns = [
  "month",
  "orders",
  "units",
  "revenue",
  "averageOrderValue",
] as const;

const monthlyGrowthColumns = [
  "month",
  "revenue",
  "previousMonthRevenue",
  "changePercent",
] as const;

const topProductsColumns = ["productName", "units", "revenue"] as const;
const topCategoriesColumns = ["categoryName", "units", "revenue"] as const;
const bestCustomersColumns = [
  "customerName",
  "customerEmail",
  "orders",
  "units",
  "revenue",
] as const;
const topCustomersByMonthColumns = [
  "month",
  "customerName",
  "customerEmail",
  "orders",
  "units",
  "revenue",
] as const;
const salesByCityColumns = ["city", "orders", "units", "revenue"] as const;
const largestOrdersColumns = [
  "orderId",
  "orderDate",
  "customerName",
  "units",
  "revenue",
] as const;
const repeatCustomerRateColumns = [
  "customers",
  "repeatCustomers",
  "repeatCustomerRate",
  "repeatRevenueShare",
] as const;
const salesByWeekdayColumns = ["weekday", "orders", "units", "revenue"] as const;

const WEEKDAY_CASE_SQL = `CASE EXTRACT(ISODOW FROM %DATE%)::int
    WHEN 1 THEN 'Monday'
    WHEN 2 THEN 'Tuesday'
    WHEN 3 THEN 'Wednesday'
    WHEN 4 THEN 'Thursday'
    WHEN 5 THEN 'Friday'
    WHEN 6 THEN 'Saturday'
    WHEN 7 THEN 'Sunday'
  END`;

const monthlyGrowthCtes = (sourceSql: string): string => `
WITH monthly AS (
  ${sourceSql}
),
growth AS (
  SELECT month, revenue,
         LAG(revenue) OVER (ORDER BY month) AS previous_revenue
  FROM monthly
),
recent AS (
  SELECT month, revenue, previous_revenue,
         CASE
           WHEN previous_revenue IS NULL OR previous_revenue = 0 THEN NULL
           ELSE round((revenue - previous_revenue) / previous_revenue * 100, 2)::text
         END AS change_percent
  FROM growth
  ORDER BY month DESC
  LIMIT 12
)
SELECT month,
       round(revenue, 2)::text AS revenue,
       round(previous_revenue, 2)::text AS "previousMonthRevenue",
       change_percent AS "changePercent"
FROM recent
ORDER BY month ASC`;

const topCustomersByMonthCtes = (perCustomerMonthSql: string): string => `
WITH per_customer_month AS (
  ${perCustomerMonthSql}
),
ranked AS (
  SELECT month, customer_name, customer_email, orders, units, revenue,
         row_number() OVER (
           PARTITION BY month
           ORDER BY revenue DESC, customer_email ASC
         ) AS position
  FROM per_customer_month
),
recent_months AS (
  SELECT DISTINCT month
  FROM per_customer_month
  ORDER BY month DESC
  LIMIT 12
)
SELECT month,
       customer_name AS "customerName",
       customer_email AS "customerEmail",
       orders,
       units,
       round(revenue, 2)::text AS revenue
FROM ranked
WHERE position <= 3
  AND month IN (SELECT month FROM recent_months)
ORDER BY month ASC, position ASC`;

const repeatCustomerRateSql = (perCustomerSql: string): string => `
WITH per_customer AS (
  ${perCustomerSql}
)
SELECT count(*)::int AS customers,
       count(*) FILTER (WHERE orders > 1)::int AS "repeatCustomers",
       round(
         100.0 * count(*) FILTER (WHERE orders > 1) / NULLIF(count(*), 0),
         2
       )::text AS "repeatCustomerRate",
       round(
         100.0 * coalesce(sum(revenue) FILTER (WHERE orders > 1), 0) / NULLIF(sum(revenue), 0),
         2
       )::text AS "repeatRevenueShare"
FROM per_customer
HAVING count(*) > 0`;

const weekdaySql = (sourceSql: string): string => `
WITH weekday_sales AS (
  ${sourceSql}
)
SELECT weekday,
       count(DISTINCT order_id)::int AS orders,
       sum(quantity)::int AS units,
       round(sum(unit_price * quantity), 2)::text AS revenue
FROM weekday_sales
GROUP BY weekday, weekday_number
ORDER BY weekday_number ASC
LIMIT 7`;

export const SALES_QUESTION_DEFINITIONS: Record<SalesQuestion, SalesQuestionDefinition> = {
  monthly_revenue: {
    question: "monthly_revenue",
    summary: "Monthly orders, units, revenue and average order value (most recent 12 months).",
    columns: monthlyRevenueColumns,
    keyColumns: ["month"],
    normalizedSql: `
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
        WHERE o.org_id = $1
        GROUP BY 1
        ORDER BY 1 DESC
        LIMIT 12
      ) recent
      ORDER BY month ASC`,
    flatSql: `
      SELECT month, orders, units, revenue,
             average_order_value AS "averageOrderValue"
      FROM (
        SELECT to_char(order_date, 'YYYY-MM') AS month,
               count(DISTINCT order_id)::int AS orders,
               sum(quantity)::int AS units,
               round(sum(unit_price * quantity), 2)::text AS revenue,
               round(
                 sum(unit_price * quantity) / NULLIF(count(DISTINCT order_id), 0),
                 2
               )::text AS average_order_value
        FROM staging.flat_sales
        WHERE org_id = $1
        GROUP BY 1
        ORDER BY 1 DESC
        LIMIT 12
      ) recent
      ORDER BY month ASC`,
  },
  monthly_growth: {
    question: "monthly_growth",
    summary: "Monthly revenue compared with the previous month, with percentage change.",
    columns: monthlyGrowthColumns,
    keyColumns: ["month"],
    normalizedSql: monthlyGrowthCtes(`
      SELECT to_char(o.order_date, 'YYYY-MM') AS month,
             sum(oi.unit_price * oi.quantity) AS revenue
      FROM public.orders o
      JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY 1`),
    flatSql: monthlyGrowthCtes(`
      SELECT to_char(order_date, 'YYYY-MM') AS month,
             sum(unit_price * quantity) AS revenue
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY 1`),
  },
  top_products: {
    question: "top_products",
    summary: "Top 10 products by revenue, with units sold.",
    columns: topProductsColumns,
    keyColumns: ["productName"],
    normalizedSql: `
      SELECT p.product_name AS "productName",
             sum(oi.quantity)::int AS units,
             round(sum(oi.unit_price * oi.quantity), 2)::text AS revenue
      FROM public.order_items oi
      JOIN public.products p
        ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      WHERE oi.org_id = $1
      GROUP BY p.product_name
      ORDER BY sum(oi.unit_price * oi.quantity) DESC, p.product_name ASC
      LIMIT 10`,
    flatSql: `
      SELECT product_name AS "productName",
             sum(quantity)::int AS units,
             round(sum(unit_price * quantity), 2)::text AS revenue
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY product_name
      ORDER BY sum(unit_price * quantity) DESC, product_name ASC
      LIMIT 10`,
  },
  top_categories: {
    question: "top_categories",
    summary: "Top 10 categories by revenue, with units sold.",
    columns: topCategoriesColumns,
    keyColumns: ["categoryName"],
    normalizedSql: `
      SELECT c.category_name AS "categoryName",
             sum(oi.quantity)::int AS units,
             round(sum(oi.unit_price * oi.quantity), 2)::text AS revenue
      FROM public.order_items oi
      JOIN public.products p
        ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      JOIN public.categories c
        ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE oi.org_id = $1
      GROUP BY c.category_name
      ORDER BY sum(oi.unit_price * oi.quantity) DESC, c.category_name ASC
      LIMIT 10`,
    flatSql: `
      SELECT product_category AS "categoryName",
             sum(quantity)::int AS units,
             round(sum(unit_price * quantity), 2)::text AS revenue
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY product_category
      ORDER BY sum(unit_price * quantity) DESC, product_category ASC
      LIMIT 10`,
  },
  best_customers: {
    question: "best_customers",
    summary: "Top 10 customers overall by revenue, with orders and units.",
    columns: bestCustomersColumns,
    keyColumns: ["customerEmail"],
    normalizedSql: `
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
      WHERE o.org_id = $1
      GROUP BY c.customer_name, c.customer_email
      ORDER BY sum(oi.unit_price * oi.quantity) DESC, c.customer_email ASC
      LIMIT 10`,
    flatSql: `
      SELECT max(customer_name) AS "customerName",
             customer_email AS "customerEmail",
             count(DISTINCT order_id)::int AS orders,
             sum(quantity)::int AS units,
             round(sum(unit_price * quantity), 2)::text AS revenue
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY customer_email
      ORDER BY sum(unit_price * quantity) DESC, customer_email ASC
      LIMIT 10`,
  },
  top_customers_by_month: {
    question: "top_customers_by_month",
    summary:
      "Top 3 customers by revenue in each of the most recent 12 months (answers who bought the most last month).",
    columns: topCustomersByMonthColumns,
    keyColumns: ["month", "customerEmail"],
    normalizedSql: topCustomersByMonthCtes(`
      SELECT to_char(o.order_date, 'YYYY-MM') AS month,
             c.customer_name AS customer_name,
             c.customer_email AS customer_email,
             count(DISTINCT o.order_id)::int AS orders,
             sum(oi.quantity)::int AS units,
             sum(oi.unit_price * oi.quantity) AS revenue
      FROM public.orders o
      JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      JOIN public.customers c
        ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      WHERE o.org_id = $1
      GROUP BY 1, c.customer_name, c.customer_email`),
    flatSql: topCustomersByMonthCtes(`
      SELECT to_char(order_date, 'YYYY-MM') AS month,
             max(customer_name) AS customer_name,
             customer_email AS customer_email,
             count(DISTINCT order_id)::int AS orders,
             sum(quantity)::int AS units,
             sum(unit_price * quantity) AS revenue
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY 1, customer_email`),
  },
  sales_by_city: {
    question: "sales_by_city",
    summary: "Top 10 cities by revenue, using the customer's current city in the normalized design.",
    columns: salesByCityColumns,
    keyColumns: ["city"],
    normalizedSql: `
      SELECT c.customer_city AS city,
             count(DISTINCT o.order_id)::int AS orders,
             sum(oi.quantity)::int AS units,
             round(sum(oi.unit_price * oi.quantity), 2)::text AS revenue
      FROM public.orders o
      JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      JOIN public.customers c
        ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      WHERE o.org_id = $1
      GROUP BY c.customer_city
      ORDER BY sum(oi.unit_price * oi.quantity) DESC, c.customer_city ASC
      LIMIT 10`,
    flatSql: `
      SELECT customer_city AS city,
             count(DISTINCT order_id)::int AS orders,
             sum(quantity)::int AS units,
             round(sum(unit_price * quantity), 2)::text AS revenue
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY customer_city
      ORDER BY sum(unit_price * quantity) DESC, customer_city ASC
      LIMIT 10`,
  },
  largest_orders: {
    question: "largest_orders",
    summary: "Top 10 orders by revenue, with date, customer, units and revenue.",
    columns: largestOrdersColumns,
    keyColumns: ["orderId"],
    normalizedSql: `
      SELECT o.order_id AS "orderId",
             o.order_date::text AS "orderDate",
             c.customer_name AS "customerName",
             sum(oi.quantity)::int AS units,
             round(sum(oi.unit_price * oi.quantity), 2)::text AS revenue
      FROM public.orders o
      JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      JOIN public.customers c
        ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      WHERE o.org_id = $1
      GROUP BY o.order_id, o.order_date, c.customer_name
      ORDER BY sum(oi.unit_price * oi.quantity) DESC, o.order_id ASC
      LIMIT 10`,
    flatSql: `
      SELECT order_id AS "orderId",
             order_date::text AS "orderDate",
             max(customer_name) AS "customerName",
             sum(quantity)::int AS units,
             round(sum(unit_price * quantity), 2)::text AS revenue
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY order_id, order_date
      ORDER BY sum(unit_price * quantity) DESC, order_id ASC
      LIMIT 10`,
  },
  repeat_customer_rate: {
    question: "repeat_customer_rate",
    summary:
      "Count of customers, repeat customers (more than one order), repeat rate and share of revenue from repeat customers.",
    columns: repeatCustomerRateColumns,
    keyColumns: [],
    normalizedSql: repeatCustomerRateSql(`
      SELECT c.customer_email,
             count(DISTINCT o.order_id)::int AS orders,
             sum(oi.unit_price * oi.quantity) AS revenue
      FROM public.orders o
      JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      JOIN public.customers c
        ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      WHERE o.org_id = $1
      GROUP BY c.customer_email`),
    flatSql: repeatCustomerRateSql(`
      SELECT customer_email,
             count(DISTINCT order_id)::int AS orders,
             sum(unit_price * quantity) AS revenue
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY customer_email`),
  },
  sales_by_weekday: {
    question: "sales_by_weekday",
    summary: "Orders, units and revenue by weekday, Monday first.",
    columns: salesByWeekdayColumns,
    keyColumns: ["weekday"],
    normalizedSql: weekdaySql(`
      SELECT ${WEEKDAY_CASE_SQL.replace("%DATE%", "o.order_date")} AS weekday,
             EXTRACT(ISODOW FROM o.order_date)::int AS weekday_number,
             o.order_id,
             oi.quantity,
             oi.unit_price
      FROM public.orders o
      JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1`),
    flatSql: weekdaySql(`
      SELECT ${WEEKDAY_CASE_SQL.replace("%DATE%", "order_date")} AS weekday,
             EXTRACT(ISODOW FROM order_date)::int AS weekday_number,
             order_id,
             quantity,
             unit_price
      FROM staging.flat_sales
      WHERE org_id = $1`),
  },
};
