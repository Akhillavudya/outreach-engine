// Must come first: src/env.ts parses at module load.
import "./load-env";

import { existsSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";

import postgres from "postgres";

import {
  databaseName,
  humanBytes,
  resolvePgTool,
  runPg,
  tableCounts,
  urlForTool,
} from "./pg";

/**
 * A restore, and the check that it worked — `PLAN.md` §8 Phase 10's Definition
 * of Done: *"A restore from backup into a clean database succeeds and the
 * runbook is accurate enough for someone else to follow."*
 *
 *   npm run db:restore -- --target outreach_restore_check
 *   npm run db:restore -- --file backups/outreach-2026-08-04.dump --target scratch
 *
 * **`--target` is required and is never inferred.** This is the whole safety
 * design of the script, and it is deliberately inconvenient. A restore is the
 * one operation in this repository that destroys data as its normal mode of
 * working, and it is run by someone who is already having a bad day. A default
 * of "the database in DATABASE_URL" would mean that a mistyped flag, or a stale
 * `.env.local` pointing at production, overwrites the live database with an old
 * copy — turning a recoverable incident into an unrecoverable one.
 *
 * So the script refuses to touch the database `DATABASE_URL` names, full stop.
 * Restoring *over* production is a real operation, but it is a deliberate one
 * that belongs in the runbook with the steps written out, not one flag away
 * from a routine verification.
 */

const DEFAULT_DIR = "backups";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

/** The most recent dump in `backups/`, so the common case needs no path. */
function latestBackup(): string {
  if (!existsSync(DEFAULT_DIR)) {
    throw new Error(`No ${DEFAULT_DIR}/ directory. Run \`npm run db:backup\` first.`);
  }

  const files = readdirSync(DEFAULT_DIR)
    .filter((name) => name.endsWith(".dump"))
    .map((name) => resolve(DEFAULT_DIR, name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);

  const newest = files[0];
  if (!newest) throw new Error(`No .dump files in ${DEFAULT_DIR}/.`);
  return newest;
}

/** Compares the restored database to its source, table by table. */
function compare(
  source: Map<string, number>,
  restored: Map<string, number>,
): { table: string; source: number; restored: number }[] {
  const names = new Set([...source.keys(), ...restored.keys()]);
  const differences: { table: string; source: number; restored: number }[] = [];

  for (const table of [...names].sort()) {
    const a = source.get(table) ?? 0;
    const b = restored.get(table) ?? 0;
    if (a !== b) differences.push({ table, source: a, restored: b });
  }

  return differences;
}

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set.");

  const target = arg("target");
  if (!target) {
    throw new Error(
      "--target is required.\n" +
        "  npm run db:restore -- --target outreach_restore_check\n" +
        "It is never inferred: a restore overwrites whatever it is pointed at.",
    );
  }

  if (!/^[a-z_][a-z0-9_]*$/.test(target)) {
    // Also the injection guard — this name is interpolated into `CREATE
    // DATABASE`, which cannot take a bound parameter.
    throw new Error(`"${target}" is not a valid database name (lowercase, digits, _).`);
  }

  const live = databaseName(url);
  if (target === live) {
    throw new Error(
      `Refusing to restore over "${live}", the database DATABASE_URL points at.\n` +
        `Restore into a scratch database and compare it first:\n` +
        `  npm run db:restore -- --target ${live}_restore_check\n` +
        `Overwriting the live database is a deliberate procedure — see docs/RUNBOOK.md.`,
    );
  }

  const file = resolve(arg("file") ?? latestBackup());
  if (!existsSync(file)) throw new Error(`No such backup: ${file}`);

  const tool = await resolvePgTool("pg_restore");

  console.log(`restoring into "${target}"`);
  console.log(`  from    ${file} (${humanBytes(statSync(file).size)})`);
  console.log(
    `  using   ${tool.viaDocker ? `${tool.command} (container)` : tool.command}`,
  );

  const admin = postgres(url, { max: 1, connect_timeout: 10, onnotice: () => {} });
  const startedAt = Date.now();

  try {
    // Dropped and recreated rather than restored into whatever was there:
    // "restore into a clean database" is the Definition of Done, and a restore
    // on top of existing rows would report success while leaving a mixture of
    // two databases that resembles neither.
    await admin.unsafe(`drop database if exists "${target}" with (force)`);
    await admin.unsafe(`create database "${target}"`);

    // D5's rule, again: a fresh database has run neither `init-db.sql` nor any
    // migration, and the dump's tables reference these types.
    const fresh = postgres(urlForTool(url, { ...tool, viaDocker: false }, target), {
      max: 1,
      connect_timeout: 10,
      onnotice: () => {},
    });
    try {
      await fresh.unsafe("create extension if not exists citext");
      await fresh.unsafe("create extension if not exists pgcrypto");
    } finally {
      await fresh.end({ timeout: 5 });
    }

    // The archive arrives on stdin rather than as a path. `pg_restore` may be
    // running inside the container, where a Windows host path is a file that
    // does not exist — see `runPg`.
    //
    // No `--exit-on-error`: the default is to continue, which is what is wanted
    // here because the two extensions created above are in the dump as well and
    // their "already exists" is expected. The row comparison below is the real
    // verdict, and it is a far better one than pg_restore's exit code.
    const result = await runPg(
      tool,
      [`--dbname=${urlForTool(url, tool, target)}`, "--no-owner", "--no-acl"],
      { stdinFile: file },
    );

    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);

    console.log(`\nrestored in ${seconds}s`);
    if (result.stderr.trim()) {
      const lines = result.stderr.trim().split("\n");
      console.log(`  ${lines.length} line(s) from pg_restore, e.g.:`);
      for (const line of lines.slice(0, 3)) console.log(`    ${line}`);
    }

    /* ---------------------------------------------------------------
     * The actual verification
     * ------------------------------------------------------------ */

    const source = await tableCounts(url);
    const restored = await tableCounts(
      urlForTool(url, { ...tool, viaDocker: false }, target),
    );

    const differences = compare(source, restored);
    const total = [...restored.values()].reduce((sum, n) => sum + n, 0);

    console.log(
      `\n${restored.size} tables, ${total.toLocaleString()} rows in "${target}".`,
    );

    if (differences.length > 0) {
      console.log(`\nMISMATCH against the live database:`);
      for (const d of differences) {
        console.log(
          `  ${d.table.padEnd(24)} source ${String(d.source).padStart(8)}  restored ${String(d.restored).padStart(8)}`,
        );
      }
      console.log(
        `\nNote: a difference is only a failure if the source has not changed\n` +
          `since the backup was taken. Compare against the counts the backup printed.`,
      );
      process.exitCode = 1;
      return;
    }

    console.log(`\nEvery table matches the live database. The backup is restorable.`);
    console.log(`\nDrop the scratch database when you are done:`);
    console.log(
      `  docker exec outreach-postgres psql -U outreach -c 'drop database ${target}'`,
    );
  } finally {
    await admin.end({ timeout: 5 });
  }
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((cause: unknown) => {
    console.error(`\nrestore failed: ${cause instanceof Error ? cause.message : cause}`);
    process.exit(1);
  });
