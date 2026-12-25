import type { Client } from "pg";

export const TEST_BRANCH_NAME = "step-05-test";
export const DEV_BRANCH_PATTERN = /^step-05($|[-_])/;
const NEON_BRANCH_ID_PATTERN = /^br-[a-z0-9-]+$/;

export interface BranchGuardOptions {
  /** Usually process.env, or a parsed env file. */
  env: Record<string, string | undefined>;
  /**
   * "dev" guards the local development scripts (migration, seed and demo)
   * through NEON_BRANCH. "test" guards anything that may reset the test
   * branch through TEST_BRANCH_NAME.
   */
  mode: "dev" | "test";
  /** Explicit branch name allowed for a non-step-05 target, e.g. a deploy branch. */
  allowBranch?: string;
}

export interface ConnectedBranchGuardOptions extends BranchGuardOptions {
  /** The connection string used to connect; only its endpoint host is inspected. */
  connectionString?: string;
}

/**
 * Refuses to run against a database branch that is not clearly a step-05
 * branch. This checks the branch names in the env file; pair it with
 * assertConnectedDatabaseBranch once connected to check the real endpoint.
 */
export function assertSafeDatabaseBranch(options: BranchGuardOptions): string {
  const { env, mode, allowBranch } = options;

  if (mode === "test") {
    const name = (env.TEST_BRANCH_NAME ?? "").trim();
    if (name !== TEST_BRANCH_NAME) {
      throw new Error(
        `Refusing to use the test database: TEST_BRANCH_NAME must be "${TEST_BRANCH_NAME}" in .env.test (got "${name || "missing"}").`,
      );
    }
    return name;
  }

  const branch = (env.NEON_BRANCH ?? "").trim();
  if (!branch) {
    throw new Error(
      "Refusing to use the database: NEON_BRANCH is not set. Run through a command that loads .env.local, which is pulled from a step-05 branch.",
    );
  }

  const lower = branch.toLowerCase();
  const protectedBranch =
    lower === "production" ||
    lower === "main" ||
    lower === "master" ||
    lower.startsWith("production-") ||
    lower.startsWith("production_") ||
    lower.startsWith("main-") ||
    lower.startsWith("main_") ||
    lower.includes("prod");
  if (protectedBranch) {
    throw new Error(
      `Refusing to run against the protected branch "${branch}". Use a step-05 branch (for example step-05-dev).`,
    );
  }

  if (DEV_BRANCH_PATTERN.test(branch)) return branch;

  const explicit = (allowBranch ?? "").trim();
  if (explicit && explicit === branch) return branch;

  throw new Error(
    `Refusing to use branch "${branch}". Expected a branch starting with "step-05" (for example step-05-dev), or pass --allow-branch ${branch} explicitly.`,
  );
}

/**
 * Checks the Neon metadata of the live connection: the branch id reported by
 * the server must match NEON_BRANCH_ID (or TEST_BRANCH_ID) in the env file,
 * and the endpoint in the URL must be the endpoint that answered. A stale
 * connection string cannot silently point a step-05 script at production.
 */
export async function assertConnectedDatabaseBranch(
  client: Pick<Client, "query">,
  options: ConnectedBranchGuardOptions,
): Promise<string> {
  const branch = assertSafeDatabaseBranch(options);
  const result = await client.query<{
    branch_id: string | null;
    endpoint_id: string | null;
  }>(
    `SELECT current_setting('neon.branch_id', true) AS branch_id,
            current_setting('neon.endpoint_id', true) AS endpoint_id`,
  );
  const row = result.rows[0];
  const actualBranchId = (row?.branch_id ?? "").trim();
  if (!NEON_BRANCH_ID_PATTERN.test(actualBranchId)) {
    throw new Error(
      "Refusing to use the database: the connection did not report a Neon branch id. This guard only allows Neon branches.",
    );
  }

  const idVariable = options.mode === "test" ? "TEST_BRANCH_ID" : "NEON_BRANCH_ID";
  const expectedBranchId = (options.env[idVariable] ?? "").trim();
  if (!NEON_BRANCH_ID_PATTERN.test(expectedBranchId)) {
    throw new Error(
      `Refusing to use the database: ${idVariable} is not set to a Neon branch id in the env file. Pull the env file again with the Neon CLI or add ${idVariable}.`,
    );
  }
  if (actualBranchId !== expectedBranchId) {
    throw new Error(
      `Refusing to use the database: the connection is to Neon branch ${actualBranchId}, but ${idVariable} is ${expectedBranchId}. The connection string and the branch id disagree.`,
    );
  }

  if (options.connectionString) {
    let urlEndpoint = "";
    try {
      const hostname = new URL(options.connectionString).hostname;
      urlEndpoint = (hostname.split(".")[0] ?? "").replace(/-pooler$/, "");
    } catch {
      throw new Error("Refusing to use the database: the connection string is not a valid URL.");
    }
    const actualEndpointId = (row?.endpoint_id ?? "").trim();
    if (!actualEndpointId || actualEndpointId !== urlEndpoint) {
      throw new Error(
        `Refusing to use the database: the connection URL endpoint does not match the Neon endpoint that answered (${actualEndpointId || "unknown"}).`,
      );
    }
  }

  return branch;
}
