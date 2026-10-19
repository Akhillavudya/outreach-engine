// Must come first: src/env.ts parses at module load.
import "./load-env";

import { existsSync, mkdirSync, statSync } from "node:fs";
import { resolve } from "node:path";

import {
  databaseName,
  humanBytes,
  maintenanceUrl,
  resolvePgTool,
  runPg,
  tableCounts,
  urlForTool,
} from "./pg";

/**
 * A backup — `PLAN.md` §8 Phase 10: "Backup and restore procedure, tested."
 *
 *   npm run db:backup
 *   npm run db:backup -- --out backups/before-migration.dump
 *
 * `-Fc` (custom format) rather than plain SQL, for three reasons that all
 * matter at the moment you are using it: it is compressed, `pg_restore` can
 * restore *selected* tables out of it, and it can be restored into a database
 * whose name differs from the one it came from — which is exactly what the
 * restore drill needs and what a plain-SQL dump makes awkward.
 *
 * The row counts printed at the end are not decoration. They are the number the
 * restore compares against, and writing them to the terminal at backup time is
 * what lets an operator answer "did this dump actually contain anything?"
 * before they need it to.
 */

const DEFAULT_DIR = "backups";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

/** `2026-08-04T13-24-05`, which sorts correctly and is a legal filename. */
function stamp(): string {
  return new Date().toISOString().replace(/\..+$/, "").replace(/:/g, "-");
}

async function main(): Promise<void> {
  const url = maintenanceUrl();

  const database = databaseName(url);
  const tool = await resolvePgTool("pg_dump");

  const out = resolve(arg("out") ?? `${DEFAULT_DIR}/${database}-${stamp()}.dump`);
  if (existsSync(out)) throw new Error(`Refusing to overwrite existing backup: ${out}`);
  mkdirSync(resolve(out, ".."), { recursive: true });

  console.log(`backing up "${database}"`);
  console.log(`  using   ${tool.command}`);
  console.log(`  host    ${new URL(url).hostname}`);
  console.log(`  to      ${out}`);

  const startedAt = Date.now();

  const result = await runPg(
    tool,
    [
      urlForTool(url),
      "--format=custom",
      // Level 6 is pg_dump's default and a sensible middle; the difference
      // between 6 and 9 on this data is seconds of CPU for a few percent.
      "--compress=6",
      // No owner or ACL statements. The restore target is a different database
      // — often a different host with different role names — and a dump that
      // insists on `ALTER TABLE ... OWNER TO neondb_owner` fails there for a
      // reason that has nothing to do with the data.
      "--no-owner",
      "--no-acl",
    ],
    { stdoutFile: out },
  );

  if (result.code !== 0) {
    throw new Error(`pg_dump exited ${result.code}\n${result.stderr}`);
  }

  const bytes = statSync(out).size;
  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);

  // A zero-byte file is a successful-looking failure, and it is the failure
  // this catches: pg_dump can exit 0 having written nothing if its output was
  // redirected somewhere it could not write.
  if (bytes === 0) {
    throw new Error(`pg_dump wrote an empty file to ${out}. The backup is not usable.`);
  }

  console.log(`\ndone in ${seconds}s — ${humanBytes(bytes)}`);

  const counts = await tableCounts(url);
  const populated = [...counts.entries()].filter(([, n]) => n > 0);
  const total = [...counts.values()].reduce((sum, n) => sum + n, 0);

  console.log(`\n${counts.size} tables, ${total.toLocaleString()} rows:`);
  for (const [table, n] of populated) {
    console.log(`  ${table.padEnd(24)} ${n.toLocaleString().padStart(9)}`);
  }
  if (populated.length === 0) console.log("  (all empty)");

  console.log(`\nVerify it restores before you need it:`);
  console.log(
    `  See docs/RUNBOOK.md; explicitly select an isolated restore destination.`,
  );
}

main()
  .then(() => process.exit(0))
  .catch((cause: unknown) => {
    console.error(`\nbackup failed: ${cause instanceof Error ? cause.message : cause}`);
    process.exit(1);
  });
