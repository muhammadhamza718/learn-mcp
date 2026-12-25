export const TEST_BRANCH_NAME = "step-05-test";
export const DEV_BRANCH_PATTERN = /^step-05($|[-_])/;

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

/**
 * Refuses to run against a database branch that is not clearly a step-05
 * branch. The bootcamp's production branch must never be migrated, seeded or
 * reset by a local script.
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
