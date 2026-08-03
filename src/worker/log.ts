import { serverEnv } from "@/env";

/**
 * Minimal structured logging for the worker.
 *
 * §2 specifies `pino` with request ids, and §8 Phase 10 is where observability
 * is actually built ("Sentry. Structured logging with request IDs and no PII").
 * This is the stub that keeps the worker legible until then: one JSON object
 * per line, which is what a log aggregator wants and what `pino` will emit too,
 * so the call sites here do not change when it is swapped in.
 *
 * TODO(phase-10): replace the implementation with pino and add Sentry to
 * {@link logger.error}. The interface is deliberately a subset of pino's.
 *
 * **No PII.** Log ids, never addresses or message bodies. A lead's email in a
 * log line is a copy of personal data outside §3.2's purge, sitting in a system
 * that was never designed to delete anything.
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

function threshold(): number {
  return ORDER[serverEnv().LOG_LEVEL];
}

function write(level: LogLevel, message: string, fields: Record<string, unknown>): void {
  if (ORDER[level] < threshold()) return;

  const line = JSON.stringify({
    level,
    time: new Date().toISOString(),
    msg: message,
    ...fields,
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
  return { err: { message: String(cause) } };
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

function build(bound: Record<string, unknown>): Logger {
  const at =
    (level: LogLevel) =>
    (message: string, fields: Record<string, unknown> = {}): void =>
      write(level, message, { ...bound, ...fields });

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

export const logger: Logger = build({ service: "worker" });
