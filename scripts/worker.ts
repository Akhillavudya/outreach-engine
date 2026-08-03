/**
 * Worker entry point for `tsx`.
 *
 *   npm run worker
 *
 * Exists only to load `.env.local` before anything else. `src/env.ts` parses at
 * module load, and `src/worker/index.ts` reaches it through its first import —
 * so the environment has to be in place before that module is even resolved,
 * which a static import at the top of this file would not guarantee.
 *
 * Next.js does this itself for the app; a process started through `tsx` has to
 * ask. The same shape as `scripts/seed-dev.ts`.
 */

// Must come first, and must be its own statement: ESM evaluates imports in
// order, so a static import of the worker below would run before this one.
import "./load-env";

await import("../src/worker/index");
