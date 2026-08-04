import { randomUUID } from "node:crypto";

import { redactFields, redactValue, scrubText } from "@/server/observability/redact";

import type { ParsedDsn } from "./dsn";

/**
 * Sentry's wire format, built by hand.
 *
 * An envelope is newline-delimited JSON: one header naming the event, one
 * header naming the item type, then the item itself. That is the whole
 * protocol, which is why `docs/DECISIONS.md` D49 concludes the SDK was not
 * earning its place here.
 *
 * Everything on its way out goes through `redact.ts` first — the same module
 * the logger uses. An error report is a copy of application state leaving the
 * building, and §8 Phase 10's "no PII" does not stop applying because the
 * destination is a debugging tool.
 */

export type SentryLevel = "fatal" | "error" | "warning" | "info" | "debug";

export interface CaptureContext {
  level?: SentryLevel;
  /** Overrides the message derived from the error. */
  message?: string;
  /** Indexed and searchable in Sentry. Scalars only — objects go to `extra`. */
  tags?: Record<string, unknown>;
  extra?: Record<string, unknown>;
  /** Which process raised it. */
  service?: string;
}

interface StackFrame {
  filename: string;
  function?: string;
  lineno: number;
  colno: number;
  in_app: boolean;
}

/**
 * Node's `err.stack` into Sentry's frame list.
 *
 * Sentry orders frames oldest-first, which is the reverse of how V8 prints
 * them, so the list is reversed — otherwise the UI shows the crash site at the
 * bottom and the entry point at the top, and every stack reads backwards.
 *
 * Frames that do not parse are dropped rather than guessed at. A malformed
 * frame renders as a blank line in the UI, which is worse than a shorter stack.
 */
export function parseStack(stack: string | undefined): StackFrame[] {
  if (!stack) return [];

  const frames: StackFrame[] = [];
  for (const line of stack.split("\n")) {
    const match = /^\s*at\s+(?:(.+?)\s+\()?(.+?):(\d+):(\d+)\)?\s*$/.exec(line);
    if (!match) continue;

    const [, fn, filename, lineno, colno] = match;
    if (!filename || !lineno || !colno) continue;

    frames.push({
      filename,
      ...(fn ? { function: fn } : {}),
      lineno: Number(lineno),
      colno: Number(colno),
      // "Ours" versus a dependency's — this is what Sentry uses to decide which
      // frame to show collapsed and which to blame the event on.
      in_app: !filename.includes("node_modules"),
    });
  }

  return frames.reverse();
}

/** Tags must be scalar strings; anything structured is dropped to `extra`. */
function splitTags(tags: Record<string, unknown> | undefined): {
  tags: Record<string, string>;
  extra: Record<string, unknown>;
} {
  const flat: Record<string, string> = {};
  const rest: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(redactFields(tags ?? {}))) {
    if (value === null || value === undefined) continue;
    if (["string", "number", "boolean"].includes(typeof value)) {
      flat[key] = String(value);
    } else {
      rest[key] = value;
    }
  }

  return { tags: flat, extra: rest };
}

export interface SentryEvent {
  event_id: string;
  timestamp: number;
  platform: "node";
  level: SentryLevel;
  environment: string;
  server_name?: string;
  exception?: {
    values: { type: string; value: string; stacktrace?: { frames: StackFrame[] } }[];
  };
  message?: { formatted: string };
  tags: Record<string, string>;
  extra: Record<string, unknown>;
}

export function buildEvent(
  cause: unknown,
  context: CaptureContext,
  environment: string,
  now: Date = new Date(),
): SentryEvent {
  const { tags, extra } = splitTags(context.tags);
  const event: SentryEvent = {
    // 32 hex characters, no dashes — Sentry rejects the dashed form.
    event_id: randomUUID().replace(/-/g, ""),
    timestamp: now.getTime() / 1000,
    platform: "node",
    level: context.level ?? "error",
    environment,
    ...(context.service ? { server_name: context.service } : {}),
    tags,
    extra: { ...extra, ...redactFields(context.extra ?? {}) },
  };

  if (cause instanceof Error) {
    event.exception = {
      values: [
        {
          type: cause.name,
          value: scrubText(cause.message),
          ...(parseStack(cause.stack).length > 0
            ? { stacktrace: { frames: parseStack(cause.stack) } }
            : {}),
        },
      ],
    };
    // The log line's own words, kept beside the exception. They are usually
    // more specific than the error's message ("job failed" plus a queue name
    // beats "fetch failed"), and losing them would make two different failures
    // group as one in Sentry.
    if (context.message) event.message = { formatted: scrubText(context.message) };
  } else if (typeof cause === "string") {
    event.message = { formatted: scrubText(cause) };
  } else {
    event.message = { formatted: scrubText(context.message ?? "Non-error thrown") };
    event.extra.cause = redactValue(cause);
  }

  return event;
}

/** Newline-delimited JSON: envelope header, item header, item. */
export function encodeEnvelope(event: SentryEvent, dsn: ParsedDsn): string {
  const header = JSON.stringify({
    event_id: event.event_id,
    sent_at: new Date().toISOString(),
    dsn: dsn.publicDsn,
  });
  const item = JSON.stringify(event);
  const itemHeader = JSON.stringify({ type: "event", length: item.length });

  return `${header}\n${itemHeader}\n${item}\n`;
}
