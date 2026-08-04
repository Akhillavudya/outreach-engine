import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { once } from "node:events";

import postgres from "postgres";

/**
 * Shared plumbing for `backup.ts` and `restore.ts` — `PLAN.md` §8 Phase 10:
 * "Backup and restore procedure, tested."
 *
 * The awkward part of that sentence is "tested". A backup script nobody has run
 * is a file, not a procedure, and the reason people do not run them is usually
 * that the client tools are not installed on the machine they are sitting at.
 * So this resolves `pg_dump` / `pg_restore` from three places, in order:
 *
 *  1. An explicit override (`PG_DUMP` / `PG_RESTORE`), for a system where the
 *     tools exist under a versioned name.
 *  2. The PATH, which is the production answer — a backup of the hosted
 *     database runs from a machine or a CI job with the client tools installed.
 *  3. The Docker Compose Postgres, which every developer here already has
 *     running (`npm run db:up`), and which ships the matching client version.
 *
 * Third is what makes the drill runnable on a laptop with no local Postgres,
 * and version-matching is not a detail: `pg_restore` from an older client
 * against a 16 dump fails on the archive format, which is a confusing way to
 * discover your backups cannot be read.
 */

const CONTAINER = process.env.PG_CONTAINER ?? "outreach-postgres";

export interface PgTool {
  command: string;
  args: string[];
  /** True when the tool runs inside the container and needs a rewritten URL. */
  viaDocker: boolean;
}

async function onPath(binary: string): Promise<boolean> {
  const probe = spawn(binary, ["--version"], { stdio: "ignore" });
  const [code] = (await once(probe, "close").catch(() => [1])) as [number | null];
  return code === 0;
}

async function dockerAvailable(): Promise<boolean> {
  const probe = spawn("docker", ["exec", CONTAINER, "true"], { stdio: "ignore" });
  const [code] = (await once(probe, "close").catch(() => [1])) as [number | null];
  return code === 0;
}

export async function resolvePgTool(
  name: "pg_dump" | "pg_restore" | "psql",
): Promise<PgTool> {
  const override = process.env[name.toUpperCase()];
  if (override) return { command: override, args: [], viaDocker: false };

  if (await onPath(name)) return { command: name, args: [], viaDocker: false };

  if (await dockerAvailable()) {
    // `-i` keeps stdin open, which `pg_restore` reading a piped archive needs.
    return { command: "docker", args: ["exec", "-i", CONTAINER, name], viaDocker: true };
  }

  throw new Error(
    `${name} is not installed and the Docker container "${CONTAINER}" is not running.\n` +
      `Either install the PostgreSQL 16 client tools, start the database with ` +
      `\`npm run db:up\`, or set ${name.toUpperCase()} to the binary's full path.`,
  );
}

/**
 * The connection URL as the tool will see it.
 *
 * Inside the container, Postgres is on `localhost:5432` — the host's `5433` is
 * a published port that does not exist in that network namespace. Getting this
 * wrong produces "connection refused" from a database that is plainly running,
 * which is a genuinely confusing half hour.
 */
export function urlForTool(url: string, tool: PgTool, database?: string): string {
  const parsed = new URL(url);
  if (database) parsed.pathname = `/${database}`;
  if (tool.viaDocker) {
    parsed.hostname = "127.0.0.1";
    parsed.port = "5432";
  }
  return parsed.toString();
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
 * Runs a Postgres client tool, streaming a file in or out.
 *
 * **The archive always travels over a pipe, never as a path argument.** When
 * the tool runs inside the container it has no access to the host filesystem,
 * so `pg_restore ... C:\...\backups\x.dump` is a file the process genuinely
 * cannot see — and pg_restore's report of that is a generic non-zero exit that
 * looks like a corrupt archive. Reading the custom-format archive from stdin
 * works identically in both cases and removes the distinction entirely.
 *
 * stderr is captured rather than inherited so a failure can be reported with
 * the reason attached. `pg_restore` writes warnings there on a completely
 * successful run, so the caller decides what a non-zero exit and a noisy
 * stderr each mean.
 */
export async function runPg(
  tool: PgTool,
  args: string[],
  options: { stdoutFile?: string; stdinFile?: string } = {},
): Promise<RunResult> {
  const child = spawn(tool.command, [...tool.args, ...args], {
    stdio: [
      options.stdinFile ? "pipe" : "ignore",
      options.stdoutFile ? "pipe" : "inherit",
      "pipe",
    ],
  });

  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  const pumps: Promise<unknown>[] = [];

  if (options.stdinFile && child.stdin) {
    const input = createReadStream(options.stdinFile);
    input.pipe(child.stdin);
    // An EPIPE here means the tool exited before reading the whole archive,
    // which the exit code below already reports. Throwing would replace that
    // with a less informative error.
    child.stdin.on("error", () => {});
    pumps.push(once(input, "close"));
  }

  if (options.stdoutFile && child.stdout) {
    const file = createWriteStream(options.stdoutFile);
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
