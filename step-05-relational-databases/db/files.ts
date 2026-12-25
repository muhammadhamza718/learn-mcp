import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Migration } from "./runner.ts";

/**
 * Reads the numbered SQL files in a migrations directory. Only Node-side code
 * (the CLI and test setup) uses this; the Worker never touches the filesystem.
 */
export async function readMigrationFiles(directory: string): Promise<Migration[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort();

  const migrations: Migration[] = [];
  for (const name of files) {
    migrations.push({
      name,
      sql: await readFile(path.join(directory, name), "utf8"),
    });
  }
  return migrations;
}
