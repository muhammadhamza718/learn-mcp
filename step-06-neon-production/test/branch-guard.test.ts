import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import {
  assertConnectedDatabaseBranch,
  assertSafeDatabaseBranch,
} from "../db/branch-guard";

function fakeClient(branchId: string | null, endpointId: string | null): Pick<Client, "query"> {
  return {
    query: async () => ({
      rows: [{ branch_id: branchId, endpoint_id: endpointId }],
    }),
  } as unknown as Pick<Client, "query">;
}

describe("assertSafeDatabaseBranch", () => {
  it("allows step-06 dev branches", () => {
    expect(assertSafeDatabaseBranch({ env: { NEON_BRANCH: "step-06-dev" }, mode: "dev" })).toBe(
      "step-06-dev",
    );
    expect(assertSafeDatabaseBranch({ env: { NEON_BRANCH: "step-06" }, mode: "dev" })).toBe("step-06");
    expect(
      assertSafeDatabaseBranch({ env: { NEON_BRANCH: "step-06-proof-20261225" }, mode: "dev" }),
    ).toBe("step-06-proof-20261225");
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

  it("requires TEST_BRANCH_NAME=step-06-test in test mode", () => {
    expect(
      assertSafeDatabaseBranch({ env: { TEST_BRANCH_NAME: "step-06-test" }, mode: "test" }),
    ).toBe("step-06-test");
    expect(() => assertSafeDatabaseBranch({ env: {}, mode: "test" })).toThrow(/TEST_BRANCH_NAME/);
    expect(() =>
      assertSafeDatabaseBranch({ env: { TEST_BRANCH_NAME: "step-06-dev" }, mode: "test" }),
    ).toThrow(/TEST_BRANCH_NAME/);
  });
});

describe("assertConnectedDatabaseBranch", () => {
  const url = "postgresql://user:pass@ep-good-123-pooler.us-east-2.aws.neon.tech/neondb";

  it("accepts a live connection whose branch id and endpoint match the env file", async () => {
    const branch = await assertConnectedDatabaseBranch(fakeClient("br-good", "ep-good-123"), {
      env: { NEON_BRANCH: "step-06-dev", NEON_BRANCH_ID: "br-good" },
      mode: "dev",
      connectionString: url,
    });
    expect(branch).toBe("step-06-dev");
  });

  it("refuses a connection to a different branch than NEON_BRANCH_ID", async () => {
    await expect(
      assertConnectedDatabaseBranch(fakeClient("br-production", "ep-good-123"), {
        env: { NEON_BRANCH: "step-06-dev", NEON_BRANCH_ID: "br-good" },
        mode: "dev",
        connectionString: url,
      }),
    ).rejects.toThrow(/connection is to Neon branch br-production/);
  });

  it("refuses a non-Neon connection, missing branch id, and mismatched endpoint", async () => {
    await expect(
      assertConnectedDatabaseBranch(fakeClient(null, null), {
        env: { NEON_BRANCH: "step-06-dev", NEON_BRANCH_ID: "br-good" },
        mode: "dev",
        connectionString: url,
      }),
    ).rejects.toThrow(/did not report a Neon branch id/);
    await expect(
      assertConnectedDatabaseBranch(fakeClient("br-good", "ep-good-123"), {
        env: { NEON_BRANCH: "step-06-dev" },
        mode: "dev",
        connectionString: url,
      }),
    ).rejects.toThrow(/NEON_BRANCH_ID is not set/);
    await expect(
      assertConnectedDatabaseBranch(fakeClient("br-good", "ep-other-999"), {
        env: { NEON_BRANCH: "step-06-dev", NEON_BRANCH_ID: "br-good" },
        mode: "dev",
        connectionString: url,
      }),
    ).rejects.toThrow(/endpoint does not match/);
  });

  it("checks TEST_BRANCH_ID for the test branch", async () => {
    await expect(
      assertConnectedDatabaseBranch(fakeClient("br-test", "ep-good-123"), {
        env: { TEST_BRANCH_NAME: "step-06-test", TEST_BRANCH_ID: "br-test" },
        mode: "test",
        connectionString: url,
      }),
    ).resolves.toBe("step-06-test");
    await expect(
      assertConnectedDatabaseBranch(fakeClient("br-other", "ep-good-123"), {
        env: { TEST_BRANCH_NAME: "step-06-test", TEST_BRANCH_ID: "br-test" },
        mode: "test",
        connectionString: url,
      }),
    ).rejects.toThrow(/connection is to Neon branch br-other, but TEST_BRANCH_ID is br-test/);
  });
});
