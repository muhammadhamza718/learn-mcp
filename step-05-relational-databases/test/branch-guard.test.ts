import { describe, expect, it } from "vitest";
import { assertSafeDatabaseBranch } from "../db/branch-guard";

describe("assertSafeDatabaseBranch", () => {
  it("allows step-05 dev branches", () => {
    expect(assertSafeDatabaseBranch({ env: { NEON_BRANCH: "step-05-dev" }, mode: "dev" })).toBe(
      "step-05-dev",
    );
    expect(assertSafeDatabaseBranch({ env: { NEON_BRANCH: "step-05" }, mode: "dev" })).toBe("step-05");
    expect(
      assertSafeDatabaseBranch({ env: { NEON_BRANCH: "step-05-proof-20261225" }, mode: "dev" }),
    ).toBe("step-05-proof-20261225");
  });

  it("refuses production, main and unrelated branches", () => {
    expect(() =>
      assertSafeDatabaseBranch({ env: { NEON_BRANCH: "production" }, mode: "dev" }),
    ).toThrow(/protected branch/);
    expect(() =>
      assertSafeDatabaseBranch({ env: { NEON_BRANCH: "main" }, mode: "dev" }),
    ).toThrow(/protected branch/);
    expect(() =>
      assertSafeDatabaseBranch({ env: { NEON_BRANCH: "production-eu" }, mode: "dev" }),
    ).toThrow(/protected branch/);
    expect(() => assertSafeDatabaseBranch({ env: {}, mode: "dev" })).toThrow(
      /NEON_BRANCH is not set/,
    );
    expect(() =>
      assertSafeDatabaseBranch({ env: { NEON_BRANCH: "scratch-branch" }, mode: "dev" }),
    ).toThrow(/Refusing to use branch/);
  });

  it("requires an explicit --allow-branch for other branches", () => {
    expect(
      assertSafeDatabaseBranch({
        env: { NEON_BRANCH: "deploy-candidate" },
        mode: "dev",
        allowBranch: "deploy-candidate",
      }),
    ).toBe("deploy-candidate");
    expect(() =>
      assertSafeDatabaseBranch({
        env: { NEON_BRANCH: "deploy-candidate" },
        mode: "dev",
        allowBranch: "step-06",
      }),
    ).toThrow(/Refusing to use branch/);
    expect(() =>
      assertSafeDatabaseBranch({
        env: { NEON_BRANCH: "production" },
        mode: "dev",
        allowBranch: "production",
      }),
    ).toThrow(/protected branch/);
  });

  it("requires TEST_BRANCH_NAME=step-05-test in test mode", () => {
    expect(
      assertSafeDatabaseBranch({ env: { TEST_BRANCH_NAME: "step-05-test" }, mode: "test" }),
    ).toBe("step-05-test");
    expect(() => assertSafeDatabaseBranch({ env: {}, mode: "test" })).toThrow(/TEST_BRANCH_NAME/);
    expect(() =>
      assertSafeDatabaseBranch({ env: { TEST_BRANCH_NAME: "step-05-dev" }, mode: "test" }),
    ).toThrow(/TEST_BRANCH_NAME/);
  });
});
