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
 *
 * ## Why `.mts` and not `.ts`
 *
 * `package.json` declares no `"type"`, so Node and esbuild treat a bare `.ts`
 * here as CommonJS — and the await below is top-level, which CommonJS cannot
 * express. The file fails to transform before a line of it runs:
 *
 *     ERROR: Top-level await is currently not supported with the "cjs" output
 *
 * `.mts` is unconditionally ESM regardless of the `"type"` field, which is also
 * what `pg-boss` v12 needs — it ships as `"type": "module"` and cannot be
 * `require`d. Switching the whole package to `"type": "module"` would fix this
 * too, and would drag every config file in the repository along with it for no
 * other reason. Renaming the one entry point that needs ESM is the smaller
 * change, and `tsconfig.json`'s `include` already covers the extension.
 */

// Must come first, and must be its own statement: ESM evaluates imports in
// order, so a static import of the worker below would run before this one.
import "./load-env";

// Node 22 defaults to `verbatim` DNS ordering, which hands back whatever the
// resolver returned first. Neon's pooler answers AAAA first, so on a network
// with no working IPv6 every connection attempt resolves to an address that
// cannot be reached: `getaddrinfo ENOTFOUND` and connect timeouts against a
// database that is perfectly healthy. It reads exactly like an outage.
//
// The npm scripts pass `--dns-result-order=ipv4first`, but `fly.toml` starts
// this file directly and never goes through them, so the flag alone would
// protect the laptop and not production. Setting it here covers every way the
// worker can be started.
import { setDefaultResultOrder } from "node:dns";

setDefaultResultOrder("ipv4first");

await import("../src/worker/index");
