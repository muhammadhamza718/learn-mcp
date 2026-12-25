import { Client } from "pg";
import { describe, expect, inject, it } from "vitest";
import { applyMigrations, type Migration } from "../db/runner";

const directDatabaseUrl = inject("testDirectDatabaseUrl") as string;

const cleanupSchemas: string[] = [];

function fixtureSchema(prefix: "track" | "data"): string {
  const name = `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  cleanupSchemas.push(name);
  return name;
}

async function withClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: directDatabaseUrl });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function dropFixtureSchemas(client: Client): Promise<void> {
  for (const schema of cleanupSchemas.splice(0)) {
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  }
}

describe("applyMigrations", () => {
  it("applies pending migrations once, in filename order, and records them", async () => {
    const tracking = fixtureSchema("track");
    const data = fixtureSchema("data");
    const migrations: Migration[] = [
      {
        name: "0002_add_item.sql",
        sql: `INSERT INTO "${data}".items (id, label) VALUES (1, 'first');`,
      },
      {
        name: "0001_create_items.sql",
        sql: `CREATE SCHEMA "${data}";
              CREATE TABLE "${data}".items (id integer PRIMARY KEY, label text NOT NULL);`,
      },
    ];

    await withClient(async (client) => {
      try {
        const first = await applyMigrations(client, migrations, { trackingSchema: tracking });
        expect(first.applied).toEqual(["0001_create_items.sql", "0002_add_item.sql"]);
        expect(first.skipped).toEqual([]);

        const items = await client.query<{ label: string }>(`SELECT label FROM "${data}".items`);
        expect(items.rows).toEqual([{ label: "first" }]);

        const tracked = await client.query<{ name: string; checksum: string; applied_at: Date }>(
          `SELECT name, checksum, applied_at FROM "${tracking}".schema_migrations ORDER BY name`,
        );
        expect(tracked.rows.map((row) => row.name)).toEqual([
          "0001_create_items.sql",
          "0002_add_item.sql",
        ]);
        for (const row of tracked.rows) {
          expect(row.checksum).toMatch(/^[0-9a-f]{64}$/);
          expect(row.applied_at).toBeInstanceOf(Date);
        }

        const second = await applyMigrations(client, migrations, { trackingSchema: tracking });
        expect(second.applied).toEqual([]);
        expect(second.skipped).toEqual(["0001_create_items.sql", "0002_add_item.sql"]);

        const count = await client.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM "${data}".items`,
        );
        expect(count.rows[0]?.count).toBe("1");
      } finally {
        await dropFixtureSchemas(client);
      }
    });
  });

  it("rejects an applied migration whose file changed, before applying anything new", async () => {
    const tracking = fixtureSchema("track");
    const data = fixtureSchema("data");
    const createItems: Migration = {
      name: "0001_create_items.sql",
      sql: `CREATE SCHEMA "${data}";
            CREATE TABLE "${data}".items (id integer PRIMARY KEY);`,
    };
    const seedItem: Migration = {
      name: "0002_seed_item.sql",
      sql: `INSERT INTO "${data}".items (id) VALUES (1);`,
    };

    await withClient(async (client) => {
      try {
        await applyMigrations(client, [createItems, seedItem], { trackingSchema: tracking });

        const edited = { ...createItems, sql: `${createItems.sql}\n-- edited after applying` };
        const pending: Migration = {
          name: "0003_more_items.sql",
          sql: `INSERT INTO "${data}".items (id) VALUES (2);`,
        };

        await expect(
          applyMigrations(client, [edited, seedItem, pending], { trackingSchema: tracking }),
        ).rejects.toThrow(/0001_create_items\.sql was modified after it was applied/);

        const items = await client.query<{ id: number }>(
          `SELECT id FROM "${data}".items ORDER BY id`,
        );
        expect(items.rows.map((row) => row.id)).toEqual([1]);
      } finally {
        await dropFixtureSchemas(client);
      }
    });
  });

  it("rolls back a failing migration, stops the run, and applies only what is pending next time", async () => {
    const tracking = fixtureSchema("track");
    const data = fixtureSchema("data");
    const createItems: Migration = {
      name: "0001_create_items.sql",
      sql: `CREATE SCHEMA "${data}";
            CREATE TABLE "${data}".items (id integer PRIMARY KEY);`,
    };
    const broken: Migration = {
      name: "0002_half_bad.sql",
      sql: `INSERT INTO "${data}".items (id) VALUES (10);
            INSERT INTO "${data}".does_not_exist (id) VALUES (11);`,
    };
    const extra: Migration = {
      name: "0003_extra.sql",
      sql: `CREATE TABLE "${data}".extra (id integer PRIMARY KEY);`,
    };

    await withClient(async (client) => {
      try {
        await expect(
          applyMigrations(client, [createItems, broken, extra], { trackingSchema: tracking }),
        ).rejects.toThrow(/0002_half_bad\.sql failed and was rolled back/);

        // The insert before the failing statement was rolled back with it.
        const items = await client.query<{ id: number }>(`SELECT id FROM "${data}".items`);
        expect(items.rows).toEqual([]);

        const tracked = await client.query<{ name: string }>(
          `SELECT name FROM "${tracking}".schema_migrations ORDER BY name`,
        );
        expect(tracked.rows.map((row) => row.name)).toEqual(["0001_create_items.sql"]);

        const extraTable = await client.query<{ table_name: string | null }>(
          "SELECT to_regclass($1) AS table_name",
          [`"${data}".extra`],
        );
        expect(extraTable.rows[0]?.table_name).toBeNull();

        const fixed: Migration = {
          name: "0002_half_bad.sql",
          sql: `INSERT INTO "${data}".items (id) VALUES (10);`,
        };
        const result = await applyMigrations(client, [createItems, fixed, extra], {
          trackingSchema: tracking,
        });
        expect(result.applied).toEqual(["0002_half_bad.sql", "0003_extra.sql"]);
        expect(result.skipped).toEqual(["0001_create_items.sql"]);

        const seeded = await client.query<{ id: number }>(`SELECT id FROM "${data}".items`);
        expect(seeded.rows.map((row) => row.id)).toEqual([10]);
      } finally {
        await dropFixtureSchemas(client);
      }
    });
  });

  it("refuses to run when an applied migration is missing from the directory", async () => {
    const tracking = fixtureSchema("track");
    const data = fixtureSchema("data");
    const createItems: Migration = {
      name: "0001_create_items.sql",
      sql: `CREATE SCHEMA "${data}";
            CREATE TABLE "${data}".items (id integer PRIMARY KEY);`,
    };
    const seedItem: Migration = {
      name: "0002_seed_item.sql",
      sql: `INSERT INTO "${data}".items (id) VALUES (1);`,
    };

    await withClient(async (client) => {
      try {
        await applyMigrations(client, [createItems, seedItem], { trackingSchema: tracking });
        await expect(
          applyMigrations(client, [createItems], { trackingSchema: tracking }),
        ).rejects.toThrow(/0002_seed_item\.sql is missing from the migrations directory/);
      } finally {
        await dropFixtureSchemas(client);
      }
    });
  });

  it("rejects a new migration that sorts before an already-applied one", async () => {
    const tracking = fixtureSchema("track");
    const data = fixtureSchema("data");
    const createItems: Migration = {
      name: "0002_create_items.sql",
      sql: `CREATE SCHEMA "${data}";
            CREATE TABLE "${data}".items (id integer PRIMARY KEY);`,
    };
    const late: Migration = {
      name: "0001_late.sql",
      sql: `CREATE TABLE "${data}".late (id integer PRIMARY KEY);`,
    };

    await withClient(async (client) => {
      try {
        await applyMigrations(client, [createItems], { trackingSchema: tracking });
        await expect(
          applyMigrations(client, [late, createItems], { trackingSchema: tracking }),
        ).rejects.toThrow(/sorts before already-applied migration 0002_create_items\.sql/);

        const tracked = await client.query<{ name: string }>(
          `SELECT name FROM "${tracking}".schema_migrations ORDER BY name`,
        );
        expect(tracked.rows.map((row) => row.name)).toEqual(["0002_create_items.sql"]);
        const lateTable = await client.query<{ table_name: string | null }>(
          "SELECT to_regclass($1) AS table_name",
          [`"${data}".late`],
        );
        expect(lateTable.rows[0]?.table_name).toBeNull();
      } finally {
        await dropFixtureSchemas(client);
      }
    });
  });

  it("rejects badly named, duplicate, or ambiguous migrations before touching the database", async () => {
    await withClient(async (client) => {
      await expect(
        applyMigrations(client, [{ name: "1_bad.sql", sql: "" }]),
      ).rejects.toThrow(/must look like 0001_short_description\.sql/);

      await expect(
        applyMigrations(client, [
          { name: "0001_first.sql", sql: "" },
          { name: "0001_second.sql", sql: "" },
        ]),
      ).rejects.toThrow(/share the number 0001/);

      await expect(
        applyMigrations(client, [], { trackingSchema: "public; DROP SCHEMA public" }),
      ).rejects.toThrow(/Invalid tracking schema name/);
    });
  });
});
