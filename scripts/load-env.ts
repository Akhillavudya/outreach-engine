import { existsSync } from "node:fs";

/**
 * Loads `.env.local` then `.env` into `process.env`.
 *
 * Next.js does this itself, so it is only needed by scripts run through `tsx`.
 * Import this module *first* — ESM evaluates imports in order, and
 * `src/env.ts` parses at module load, so anything importing it before this has
 * already failed.
 *
 * Uses Node's built-in loader rather than `dotenv`: it is available from Node
 * 20.12, and like `--env-file` it does not overwrite variables already set in
 * the real environment.
 *
 * That last property is load-bearing, so do not "fix" it into an override. CI
 * depends on it, and so does `npm run worker:prod`, which runs this same worker
 * against the production database from a development machine by passing
 * `--env-file=.env.production.local`. Those values are in `process.env` before
 * this module executes, so the `.env.local` below cannot pull the worker back
 * to the local Docker Postgres — which, for a process that sends real mail, is
 * the difference between a test send and a live campaign hitting the wrong
 * database.
 */
for (const file of [".env.local", ".env"]) {
  if (existsSync(file)) process.loadEnvFile(file);
}
