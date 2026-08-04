import { z } from "zod";

import { serverEnv } from "@/env";

import { createHttpClient, type HttpClient } from "../http";
import { parseDsn, type ParsedDsn } from "./dsn";
import {
  buildEvent,
  encodeEnvelope,
  type CaptureContext,
  type SentryLevel,
} from "./envelope";

/**
 * Error reporting — `PLAN.md` §8 Phase 10: "Sentry."
 *
 * Built on `createHttpClient` rather than `@sentry/nextjs`, for the reasons in
 * `docs/DECISIONS.md` D49. §0 rule 6 requires every network call to go through
 * a typed client with a timeout and a retry policy, and an ESLint rule bans
 * `fetch` outside `src/server/clients/**` — an SDK satisfies neither.
 *
 * Three properties this must have, in order of importance:
 *
 *  1. **Silent without a DSN.** `SENTRY_DSN` is optional (`docs/FREE_TIER.md`)
 *     and unset is the default configuration, so the no-op path is the common
 *     one and the one that is tested hardest.
 *  2. **Never throws, never rejects, never blocks.** Every call site is already
 *     handling a failure. A reporter that adds a second one, or that adds four
 *     seconds to a request while it times out, is worse than no reporter.
 *  3. **Bounded.** A job retrying against a broken provider can raise the same
 *     error thousands of times in an hour, and Sentry's free tier is 5,000
 *     events a month. The quota is spent on first occurrences or it is wasted.
 *
 * The reporter is a value built from an injected `HttpClient`, following the
 * shape D21 chose for the LLM providers: everything here is testable with no
 * DSN, no key and no network.
 */

/** Generous for a single-operator deployment; a hard ceiling under a storm. */
export const MAX_EVENTS_PER_WINDOW = 30;
export const WINDOW_MS = 60_000;

/**
 * Short, because this runs while something is already wrong. Sentry being slow
 * must not extend an outage.
 */
const TIMEOUT_MS = 4_000;

export interface Reporter {
  capture(cause: unknown, context?: CaptureContext): void;
  /** Test hook: resolves once every in-flight send has settled. */
  flush(): Promise<void>;
  /** Events refused by the local rate limit in the current window. */
  dropped(): number;
}

export interface ReporterOptions {
  dsn: ParsedDsn;
  client: HttpClient;
  environment: string;
  /** Injected in tests. */
  now?: () => number;
  /** Where a failure of the reporter itself is written. Never the logger. */
  onInternalError?: (message: string) => void;
}

/** Sentry answers `{"id": "..."}`. Nothing downstream reads it. */
const responseSchema = z.unknown();

export function createReporter(options: ReporterOptions): Reporter {
  const now = options.now ?? Date.now;
  const inFlight = new Set<Promise<unknown>>();

  let windowStartedAt = now();
  let sentInWindow = 0;
  let droppedInWindow = 0;

  function claimSlot(): boolean {
    const at = now();
    if (at - windowStartedAt >= WINDOW_MS) {
      if (droppedInWindow > 0) {
        options.onInternalError?.(
          `sentry dropped ${droppedInWindow} events to its local rate limit`,
        );
      }
      windowStartedAt = at;
      sentInWindow = 0;
      droppedInWindow = 0;
    }

    if (sentInWindow >= MAX_EVENTS_PER_WINDOW) {
      droppedInWindow += 1;
      return false;
    }

    sentInWindow += 1;
    return true;
  }

  return {
    capture(cause, context = {}) {
      if (!claimSlot()) return;

      const event = buildEvent(cause, context, options.environment, new Date(now()));
      const body = encodeEnvelope(event, options.dsn);

      const sent = options.client
        .request({
          path: options.dsn.endpoint,
          method: "POST",
          body,
          headers: {
            "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${options.dsn.publicKey}, sentry_client=outreach-engine/1`,
          },
          schema: responseSchema,
        })
        .catch(() => {
          // Swallowed on purpose. There is nowhere left to report a failure to
          // report, and an unhandled rejection in a floating promise takes the
          // whole process down — which is the opposite of what this is for.
        })
        .finally(() => {
          inFlight.delete(sent);
        });

      inFlight.add(sent);
    },

    async flush() {
      await Promise.allSettled([...inFlight]);
    },

    dropped() {
      return droppedInWindow;
    },
  };
}

/* -------------------------------------------------------------------------
 * The process-wide reporter
 * ---------------------------------------------------------------------- */

/** `null` once resolved to "no DSN", so the environment is read at most once. */
let resolved: Reporter | null | undefined;

function reporter(): Reporter | null {
  if (resolved !== undefined) return resolved;

  let raw: string | undefined;
  let environment = "development";

  try {
    const env = serverEnv();
    raw = env.SENTRY_DSN;
    environment = env.NODE_ENV;
  } catch {
    // The environment is unparseable, so nothing can be reported anywhere.
    resolved = null;
    return resolved;
  }

  if (!raw) {
    resolved = null;
    return resolved;
  }

  const dsn = parseDsn(raw);
  if (!dsn) {
    // Straight to stderr, not through the logger: the logger calls back into
    // this module on every error, and a cycle here would not terminate.
    internalError("SENTRY_DSN is not a valid Sentry DSN; error reporting is off");
    resolved = null;
    return resolved;
  }

  resolved = createReporter({
    dsn,
    environment,
    client: createHttpClient({
      timeoutMs: TIMEOUT_MS,
      // One retry only. A dropped report is an acceptable loss; a client
      // retrying with backoff while the process is trying to exit is not.
      retry: { attempts: 2, baseDelayMs: 250, maxDelayMs: 1_000 },
      headers: { "content-type": "application/x-sentry-envelope" },
    }),
    onInternalError: internalError,
  });

  return resolved;
}

function internalError(message: string): void {
  process.stderr.write(
    `${JSON.stringify({ level: "warn", time: new Date().toISOString(), msg: message, service: "sentry" })}\n`,
  );
}

/**
 * Report an error. Returns immediately; the send happens in the background.
 *
 * Deliberately not `async`. Making it awaitable would invite a call site to
 * `await` it on a request path, and the whole point is that a failing error
 * reporter cannot slow anything down.
 */
export function captureException(cause: unknown, context: CaptureContext = {}): void {
  reporter()?.capture(cause, context);
}

/** A state the code noticed and handled, with no `Error` behind it. */
export function captureMessage(
  message: string,
  context: Omit<CaptureContext, "message"> = {},
): void {
  captureException(message, { level: "warning", ...context });
}

/**
 * Waits for in-flight reports to settle.
 *
 * Used by the worker's crash handlers, which are the one place where waiting is
 * correct: the process is about to exit and an unsent report is a lost one.
 */
export async function flushSentry(): Promise<void> {
  await reporter()?.flush();
}

/** Test hook — drops the memoised reporter so the environment is read again. */
export function resetSentry(): void {
  resolved = undefined;
}

export { parseDsn };
export type { CaptureContext, SentryLevel, ParsedDsn };
