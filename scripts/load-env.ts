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
 * the real environment, which is what CI depends on.
 */
for (const file of [".env.local", ".env"]) {
  if (existsSync(file)) process.loadEnvFile(file);
}
