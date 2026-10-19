import { spawn } from "node:child_process";
import { createWriteStream, existsSync, readdirSync } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import { Transform } from "node:stream";

import postgres from "postgres";

/**
 * Shared plumbing for `backup.ts` and `restore.ts` — `PLAN.md` §8 Phase 10:
 * "Backup and restore procedure, tested."
 *
 * The awkward part of that sentence is "tested". A backup script nobody has run
 * is a file, not a procedure, and the reason people do not run them is usually
 * that the client tools are not installed on the machine they are sitting at.
 * Resolve PostgreSQL client tools without requiring a database service locally:
 *
 *  1. An explicit override (`PG_DUMP` / `PG_RESTORE`), for a system where the
 *     tools exist under a versioned name.
 *  2. The PATH, which is the production answer — a backup of the hosted
 *     database runs from a machine or a CI job with the client tools installed.
 *  3. A native Windows installation, newest version first.
 * PG_BIN explicitly selects a client directory before PATH is considered.
 * Use a client version at least as new as the server when taking a backup.
 */

export interface PgTool {
  command: string;
  args: string[];
}

async function onPath(binary: string): Promise<boolean> {
  const probe = spawn(binary, ["--version"], { stdio: "ignore" });
  const [code] = (await once(probe, "close").catch(() => [1])) as [number | null];
  return code === 0;
}

export async function resolvePgTool(
  name: "pg_dump" | "pg_restore" | "psql",
): Promise<PgTool> {
  const override = process.env[name.toUpperCase()];
  const executable = process.platform === "win32" ? `${name}.exe` : name;
  const configured =
    override || (process.env.PG_BIN && join(process.env.PG_BIN, executable));
  if (configured) {
    if (!(await onPath(configured)))
      throw new Error(
        `Cannot run configured ${name}. Check ${name.toUpperCase()} / PG_BIN.`,
      );
    return { command: configured, args: [] };
  }

  if (await onPath(name)) return { command: name, args: [] };

  if (process.platform === "win32") {
    const root = join(process.env.ProgramFiles ?? "C:\\Program Files", "PostgreSQL");
    if (existsSync(root)) {
      const versions = readdirSync(root)
        .filter((version) => /^\d+(\.\d+)?$/.test(version))
        .sort((a, b) => Number(b) - Number(a));
      for (const version of versions) {
        const command = join(root, version, "bin", executable);
        if (await onPath(command)) return { command, args: [] };
      }
    }
  }

  throw new Error(
    `${name} is unavailable. Install native PostgreSQL client tools, or set ` +
      `PG_BIN / ${name.toUpperCase()} to their installed location. No local database service is required.`,
  );
}

/**
 * The connection URL as the tool will see it.
 *
 * Only the database name may change. Preserve the host, port and TLS options.
 */
export function urlForTool(url: string, database?: string): string {
  const parsed = new URL(url);
  if (database) parsed.pathname = `/${database}`;
  return parsed.toString();
}

/** Backups and restores use a direct connection, with no host guessing. */
export function maintenanceUrl(
  env: Record<string, string | undefined> = process.env,
): string {
  const url = env.DIRECT_DATABASE_URL || env.DATABASE_URL;
  if (!url) throw new Error("DIRECT_DATABASE_URL or DATABASE_URL must be set.");
  const parsed = new URL(url);
  if (!/^postgres(ql)?:$/.test(parsed.protocol))
    throw new Error("Expected a PostgreSQL URL.");
  if (parsed.hostname.endsWith(".neon.tech") && parsed.hostname.includes("-pooler")) {
    throw new Error(
      "Set DIRECT_DATABASE_URL to the direct Neon connection before backup or restore.",
    );
  }
  return url;
}

/** The database named by a connection URL. */
export function databaseName(url: string): string {
  return new URL(url).pathname.replace(/^\//, "");
}

export interface RunResult {
  code: number;
  stderr: string;
}

/**
 * Runs a Postgres client tool, optionally streaming its output to a file.
 *
 * stderr is captured rather than inherited so a failure can be reported with
 * the reason attached.
 */
export async function runPg(
  tool: PgTool,
  args: string[],
  options: { stdoutFile?: string } = {},
): Promise<RunResult> {
  const child = spawn(tool.command, [...tool.args, ...args], {
    stdio: ["ignore", options.stdoutFile ? "pipe" : "inherit", "pipe"],
  });

  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  const pumps: Promise<unknown>[] = [];

  if (options.stdoutFile && child.stdout) {
    const file = createWriteStream(options.stdoutFile, { flags: "wx" });
    child.stdout.pipe(file);
    pumps.push(once(file, "close"));
  }

  const [[code]] = (await Promise.all([once(child, "close"), ...pumps])) as [
    [number | null],
    ...unknown[],
  ];
  return { code: code ?? 1, stderr };
}

/**
 * Drops the lines of a SQL script that `keep` rejects, splitting on newlines
 * across chunk boundaries.
 */
export function filterLines(keep: (line: string) => boolean): Transform {
  let partial = "";
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      const lines = (partial + chunk.toString()).split("\n");
      partial = lines.pop() ?? "";
      done(
        null,
        lines
          .filter(keep)
          .map((line) => `${line}\n`)
          .join(""),
      );
    },
    flush(done) {
      done(null, partial && keep(partial) ? partial : "");
    },
  });
}

/**
 * `pg_restore` 17+ writes `SET transaction_timeout = 0;` into every restore,
 * whatever the target's version, and a 16 server rejects the parameter.
 * Neon runs 16 and the native client is 18, so a direct `pg_restore --dbname`
 * fails on its first statement.
 */
export function supportsTransactionTimeout(serverVersionNum: number): boolean {
  return serverVersionNum >= 170000;
}

export const isTransactionTimeoutLine = (line: string): boolean =>
  /^SET transaction_timeout = /.test(line);

/**
 * Restores a custom-format archive into `url`: `pg_restore` renders it as a
 * single-transaction SQL script and `psql` runs it with `ON_ERROR_STOP`, so any
 * error rolls the whole restore back. Going through a script is what lets the
 * one statement older servers cannot run be removed.
 */
export async function restoreArchive(
  file: string,
  url: string,
  options: { stripTransactionTimeout: boolean },
): Promise<RunResult> {
  const [restoreTool, psqlTool] = await Promise.all([
    resolvePgTool("pg_restore"),
    resolvePgTool("psql"),
  ]);

  const dump = spawn(
    restoreTool.command,
    [
      ...restoreTool.args,
      file,
      "--file=-",
      "--no-owner",
      "--no-acl",
      "--single-transaction",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const apply = spawn(
    psqlTool.command,
    [
      ...psqlTool.args,
      `--dbname=${url}`,
      "--no-psqlrc",
      "--quiet",
      "--set=ON_ERROR_STOP=1",
    ],
    { stdio: ["pipe", "ignore", "pipe"] },
  );

  let stderr = "";
  const collect = (chunk: Buffer) => {
    stderr += chunk.toString();
  };
  dump.stderr.on("data", collect);
  apply.stderr.on("data", collect);

  const filter = filterLines((line) =>
    options.stripTransactionTimeout ? !isTransactionTimeoutLine(line) : true,
  );
  dump.stdout.pipe(filter).pipe(apply.stdin);
  // If psql stops early its stdin closes under the pipe. The exit codes below
  // carry the reason; an EPIPE would only replace it with a worse one.
  apply.stdin.on("error", () => {});
  // And if psql exits first, pg_restore must not be left writing to nobody.
  apply.on("close", () => dump.kill());

  const [[dumpCode], [applyCode]] = (await Promise.all([
    once(dump, "close"),
    once(apply, "close"),
  ])) as [[number | null], [number | null]];

  // psql's verdict decides: pg_restore is killed (non-zero) whenever psql fails.
  if (applyCode !== 0) return { code: applyCode ?? 1, stderr };
  return { code: dumpCode ?? 1, stderr };
}

/**
 * Row counts for every table in `public`, so a restore can be compared to its
 * source table by table.
 *
 * Every table, discovered at runtime, rather than a hand-written list: the
 * point of the comparison is to catch a table that did **not** come back, and a
 * list written by hand cannot contain the table someone adds next month.
 */
export async function tableCounts(url: string): Promise<Map<string, number>> {
  const sql = postgres(url, { max: 1, connect_timeout: 10, onnotice: () => {} });
  try {
    const tables = await sql<{ table_name: string }[]>`
      select table_name
      from information_schema.tables
      where table_schema = 'public' and table_type = 'BASE TABLE'
      order by table_name
    `;

    const counts = new Map<string, number>();
    for (const { table_name: name } of tables) {
      const [row] = await sql<{ n: string }[]>`
        select count(*)::text as n from ${sql(name)}
      `;
      counts.set(name, Number(row?.n ?? 0));
    }
    return counts;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** Formats bytes for a human reading a terminal, not for a machine. */
export function humanBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}
