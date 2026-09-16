import { serverEnv } from "@/env";

import { captureException } from "../clients/sentry";
import { redactFields, scrubText } from "./redact";

/**
 * Structured logging for both halves of the system — `PLAN.md` §8 Phase 10:
 * "Structured logging with request IDs and no PII."
 *
 * One JSON object per line on stdout, which is what every log aggregator wants
 * and what both deployment targets (`docs/DEPLOY.md`) collect for free: Vercel
 * captures the app's stdout, Fly captures the worker's.
 *
 * **Not `pino`, which §2 names.** Recorded as D48 in `docs/DECISIONS.md`. The
 * short version: this interface is already a subset of pino's, the output shape
 * is already pino's, it is unit tested, and the one thing pino would have added
 * — redaction — is `redact.ts`, which the Sentry client needs to share anyway.
 * Adding the dependency would change nothing about what is emitted.
 *
 * Two things happen to every line that a bare `console.log` would not do:
 *
 *  1. **Redaction** (`./redact.ts`), so "no PII" is a property of the logger
 *     rather than of every call site remembering.
 *  2. **`error` and `fatal` also raise a Sentry event**, so there is no way to
 *     report a failure to the logs and forget to report it to the alerting.
 *     One call, both destinations.
 */

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

const ORDER: Record<LogLevel, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
};

/**
 * Read per line rather than captured at module load.
 *
 * `serverEnv()` caches, so this is a property read — and reading it late means a
 * test can set `LOG_LEVEL` after importing the logger, which importing modules
 * in dependency order would otherwise make impossible.
 */
function threshold(): number {
  try {
    return ORDER[serverEnv().LOG_LEVEL];
  } catch {
    // A logger that throws because the environment is misconfigured cannot
    // report the misconfiguration. Fall back and stay useful.
    return ORDER.info;
  }
}

function write(level: LogLevel, message: string, fields: Record<string, unknown>): void {
  if (ORDER[level] < threshold()) return;

  const line = JSON.stringify({
    level,
    time: new Date().toISOString(),
    msg: scrubText(message),
    ...redactFields(fields),
  });

  if (ORDER[level] >= ORDER.error) process.stderr.write(`${line}\n`);
  else process.stdout.write(`${line}\n`);
}

/** Serialises an error without dragging a stack into every line. */
export function errorFields(cause: unknown): Record<string, unknown> {
  if (cause instanceof Error) {
    return {
      err: {
        name: cause.name,
        message: cause.message,
        ...("kind" in cause ? { kind: (cause as { kind: unknown }).kind } : {}),
      },
    };
  }
  // Not an `Error`. `String(value)` renders every plain object as the useless
  // "[object Object]", which is exactly what happened on 2026-09-16: pg-boss
  // emits plain objects on its `error` event, a pool disruption produced dozens
  // of lines, and not one of them said what had failed.
  if (typeof cause === "object" && cause !== null) {
    const record = cause as Record<string, unknown>;
    const message =
      typeof record.message === "string" && record.message !== ""
        ? record.message
        : describe(cause);

    return {
      err: {
        ...(typeof record.name === "string" ? { name: record.name } : {}),
        message,
        ...(typeof record.code === "string" ? { code: record.code } : {}),
      },
    };
  }

  return { err: { message: String(cause) } };
}

/**
 * Last resort for an object carrying no `message`: keep its shape rather than
 * discard it. Driver errors reference sockets and pools, so the replacer drops
 * anything already seen — a log line that throws while stringifying is a log
 * line nobody gets.
 */
function describe(value: object): string {
  try {
    const seen = new WeakSet<object>();
    return (
      JSON.stringify(value, (_key, inner: unknown) => {
        if (typeof inner === "object" && inner !== null) {
          if (seen.has(inner)) return "[circular]";
          seen.add(inner);
        }
        return inner;
      }) ?? String(value)
    );
  } catch {
    return String(value);
  }
}

export interface Logger {
  trace(message: string, fields?: Record<string, unknown>): void;
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  fatal(message: string, fields?: Record<string, unknown>): void;
  /** A child logger whose fields are merged into every line. */
  child(fields: Record<string, unknown>): Logger;
}

/**
 * `cause` is a reserved field: the original thrown value, for alerting only.
 *
 * Call sites spread `errorFields(cause)` to get a compact `err` object into the
 * log line, which deliberately drops the stack — a stack in every line makes
 * the logs unreadable. But Sentry wants exactly that stack, and by the time the
 * logger is called the original `Error` is otherwise gone.
 *
 * So `{ cause, ...errorFields(cause) }` is the idiom: `err` is what gets
 * written, `cause` is what gets reported, and `cause` never reaches the log
 * line because it would be the same information twice.
 */
const ALERT_FIELD = "cause";

function build(bound: Record<string, unknown>): Logger {
  const at =
    (level: LogLevel) =>
    (message: string, fields: Record<string, unknown> = {}): void => {
      const merged = { ...bound, ...fields };
      const { [ALERT_FIELD]: cause, ...loggable } = merged;

      write(level, message, loggable);

      if (ORDER[level] >= ORDER.error) {
        // Never awaited and never allowed to throw: an error reporter that
        // becomes the error is worse than no error reporter.
        captureException(cause ?? loggable.err ?? message, {
          level: level === "fatal" ? "fatal" : "error",
          message,
          tags: loggable,
        });
      }
    };

  return {
    trace: at("trace"),
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
    fatal: at("fatal"),
    child: (fields) => build({ ...bound, ...fields }),
  };
}

/**
 * A logger tagged with which process emitted the line.
 *
 * The app and the worker write to two different collectors in production, but
 * they share a database and both run `metrics.rollup`-adjacent code, so a
 * question like "who wrote this activity row" needs the tag to be answerable
 * once the logs are in one place.
 */
export function createLogger(service: string): Logger {
  return build({ service });
}

/** The app's logger. The worker's is in `src/worker/log.ts`. */
export const logger: Logger = createLogger("app");
