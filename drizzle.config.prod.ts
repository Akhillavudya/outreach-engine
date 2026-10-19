import { existsSync, readFileSync } from "node:fs";

import { defineConfig } from "drizzle-kit";

/**
 * The same configuration as `drizzle.config.ts`, pointed at Neon.
 *
 * A separate file rather than a flag on the default one, for the same reason
 * `worker:prod` is a separate script: which database a migration lands in is
 * the single most consequential thing about running one, so it is named in the
 * command rather than inferred from an environment variable that may or may not
 * have survived the shell.
 *
 * The loader below is duplicated from `drizzle.config.ts` on purpose —
 * drizzle-kit imports a config module for its default export and evaluates it
 * immediately, so importing the other config here to reuse the function would
 * also run its `DIRECT_DATABASE_URL` check against the *local* environment
 * before this file had a chance to point it anywhere else.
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

// Production first. `loadEnvFile` never overwrites a key that is already set,
// so this is what stops `.env.local`'s development database from winning.
loadEnvFile(".env.production.local");

/**
 * Neon's *direct* URL, never the pooled one.
 *
 * `docs/DEPLOY.md` §2 states the failure mode: run migrations through the
 * pooler and they "appear to work and then fail in confusing ways", because a
 * pooled connection cannot issue every statement drizzle-kit needs. Falling
 * back to `DATABASE_URL` here would reintroduce exactly that, so this one does
 * not fall back.
 */
const url = process.env.DIRECT_DATABASE_URL;
if (!url) {
  throw new Error(
    "DIRECT_DATABASE_URL must be set in .env.production.local to migrate " +
      "production. It is Neon's direct (non-pooled) connection string — the " +
      "one without `-pooler` in the host.",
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
