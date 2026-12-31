import { Client } from "pg";
import { assertConnectedDatabaseBranch, assertSafeDatabaseBranch } from "../db/branch-guard.ts";
import { seedCompanyFromDemo } from "../db/seed.ts";
import { configureSessionTimeouts } from "../db/session.ts";

function readOption(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === flag) return args[i + 1];
    if (arg?.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return undefined;
}

const args = process.argv.slice(2);
const orgArg = readOption(args, "--org") ?? "";
const allowBranch = readOption(args, "--allow-branch");
const replace = args.includes("--replace");
const connectionString = process.env.DATABASE_URL_UNPOOLED;
const usage =
  "Usage: npm run db:seed -- --org <orgId> [--replace] [--allow-branch <branch>]";

async function main(): Promise<void> {
  if (!orgArg.trim()) {
    console.error(usage);
    process.exitCode = 1;
    return;
  }
  if (!connectionString) {
    console.error(
      'Missing DATABASE_URL_UNPOOLED. Run this through "npm run db:seed -- --org <orgId>", which loads .env.local.',
    );
    process.exitCode = 1;
    return;
  }

  try {
    assertSafeDatabaseBranch({ env: process.env, mode: "dev", allowBranch });
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Unsafe database branch.");
    process.exitCode = 1;
    return;
  }

  const client = new Client({ connectionString });
  client.on("error", (error) => {
    const code = (error as { code?: string }).code ?? error.name;
    console.error("Database client error:", code);
  });

  let connected = false;
  try {
    try {
      await client.connect();
      connected = true;
    } catch (error) {
      const code = (error as { code?: string }).code ?? (error instanceof Error ? error.name : "unknown");
      console.error(`Could not connect to the database (${code}). Check DATABASE_URL_UNPOOLED.`);
      process.exitCode = 1;
      return;
    }

    await configureSessionTimeouts(client);
    await assertConnectedDatabaseBranch(client, {
      env: process.env,
      mode: "dev",
      allowBranch,
      connectionString,
    });

    const result = await seedCompanyFromDemo(client, orgArg, { replace });
    console.log(
      `Seeded org "${result.targetOrgId}": copied ${result.flatSalesRowsCopied} flat sales, ` +
        `${result.customersCopied} customers, ${result.categoriesCopied} categories, ` +
        `${result.productsCopied} products, ${result.ordersCopied} orders and ` +
        `${result.orderItemsCopied} order items from the demo company.`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Seeding failed.");
    process.exitCode = 1;
  } finally {
    if (connected) await client.end().catch(() => undefined);
  }
}

await main();
