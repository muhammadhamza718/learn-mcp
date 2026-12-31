import { readFileSync } from "node:fs";

export type EnvMap = Record<string, string>;

/** Minimal .env reader for Node-side test tooling (never logs values). */
export function readEnvFile(filePath: string): EnvMap {
  let contents: string;
  try {
    contents = readFileSync(filePath, "utf8");
  } catch {
    throw new Error(`Missing env file ${filePath}.`);
  }

  const values: EnvMap = {};
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.replace(/^\uFEFF/, "").trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1] ?? "";
    let value = (match[2] ?? "").trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

export function requireEnv(values: EnvMap, name: string, file: string): string {
  const value = values[name];
  if (!value) throw new Error(`${file} is missing ${name}.`);
  return value;
}

/** Neon pooled hosts add "-pooler"; strip it so both hosts compare equal. */
export function normalizedEndpoint(connectionString: string): string {
  const url = new URL(connectionString);
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error("Database URL must use the postgres:// or postgresql:// scheme.");
  }
  const host = url.hostname.replace("-pooler.", ".");
  return `${host}:${url.port || "5432"}`;
}
