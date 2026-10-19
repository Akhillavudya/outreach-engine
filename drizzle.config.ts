import { existsSync, readFileSync } from "node:fs";

import { defineConfig } from "drizzle-kit";

/**
 * drizzle-kit runs outside Next, so it does not get `.env.local` for free, and
 * it bundles this config in a context where dotenv's side effects do not stick.
 * Parsing the file directly is a few lines and removes the ambiguity entirely.
 */
function loadEnvFile(path: string): void {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, key, rawValue] = match;
    if (!key || process.env[key] !== undefined) continue;
    const value = (rawValue ?? "").trim().replace(/^(['"])(.*)\1$/, "$2");
    if (value !== "") process.env[key] = value;
  }
}

loadEnvFile(".env.local");
loadEnvFile(".env");

const url = process.env.DIRECT_DATABASE_URL ?? process.env.DATABASE_URL;
if (!url) {
  throw new Error(
    "DIRECT_DATABASE_URL or DATABASE_URL must be set to run drizzle-kit. " +
      "Configure an isolated Neon development database or native PostgreSQL in .env.local.",
  );
}

export default defineConfig({
  schema: "./src/server/db/schema/index.ts",
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: { url },
  casing: "snake_case",
  verbose: true,
  strict: true,
});
