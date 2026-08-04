/**
 * The one definition of "this must not leave the process" — `PLAN.md` §8 Phase
 * 10: "Structured logging with request IDs and **no PII**."
 *
 * Shared by the logger and by the Sentry client, deliberately. Two lists would
 * drift, and the day they drifted would be the day an address that never
 * appears in a log line shows up in an error report instead.
 *
 * **Why this is enforced here rather than at the call sites.** Every call site
 * in the codebase already logs ids only, and that is the right habit — but a
 * habit is not a guarantee. §3.2 requires that a lead can be genuinely purged,
 * and a log aggregator is a system with no delete button and no `workspaceId`
 * filter. The cost of one careless `log.info("sent", { to: lead.email })` is a
 * copy of personal data outside the purge, forever. So the logger removes it
 * whether or not the caller remembered.
 *
 * Two passes, because either alone leaks:
 *
 *  1. **By key.** Anything under a key that names personal data is replaced
 *     wholesale. This catches structured objects — a whole Gmail payload under
 *     `raw`, a whole webhook body under `payload`.
 *  2. **By value.** Any email address surviving in a string is replaced,
 *     whatever key it sits under. This catches the case the key list cannot
 *     predict: an address inside a provider's error message, which is exactly
 *     where Google likes to put them.
 */

export const REDACTED = "[redacted]";
export const REDACTED_EMAIL = "[email]";

/**
 * Substrings that make a key sensitive, matched case-insensitively.
 *
 * Substring rather than exact match, because the same fact appears under a
 * dozen names in this schema — `email`, `attendeeEmail`, `fromEmail`,
 * `leadEmail`, `toEmail` — and a list of exact names is a list that is one new
 * column out of date.
 *
 * Deliberately **not** here:
 *
 *  - `name` on its own. `err.name` is the error class, `queue` handlers log
 *    job names, and redacting all of them would cost most of the diagnostic
 *    value of the logs to protect a field that is already covered by
 *    `firstName` / `lastName`.
 *  - `message`. An error message is the single most useful thing in a failure
 *    line. The value pass scrubs any address inside it instead.
 */
const SENSITIVE_KEY_PARTS = [
  "email",
  "phone",
  "firstname",
  "lastname",
  "fullname",
  "attendeename",
  "subject",
  "body",
  "snippet",
  "notes",
  "raw",
  "payload",
  "token",
  "secret",
  "password",
  "apikey",
  "authorization",
  "cookie",
] as const;

/** Guards against a cyclic or absurdly deep object turning a log line into a hang. */
const MAX_DEPTH = 6;
/** Beyond this, an array is summarised rather than serialised. */
const MAX_ARRAY = 50;

/**
 * Matches an address well enough to remove it.
 *
 * Deliberately loose. A false positive costs a mangled log line; a false
 * negative costs personal data in a system that cannot delete it, so this errs
 * towards over-matching.
 */
const EMAIL_PATTERN = /[\w!#$%&'*+/=?^`{|}~.-]+@[\w-]+(?:\.[\w-]+)+/g;

export function isSensitiveKey(key: string): boolean {
  const normalised = key.toLowerCase();
  return SENSITIVE_KEY_PARTS.some((part) => normalised.includes(part));
}

/** Removes any address from a string, leaving the rest of it readable. */
export function scrubText(value: string): string {
  return value.replace(EMAIL_PATTERN, REDACTED_EMAIL);
}

/**
 * A deep copy with the sensitive parts removed.
 *
 * Returns plain JSON-able values only: anything the serialiser could not
 * represent (a function, a class instance with behaviour) is reduced to a
 * string, so a log line can never fail to stringify and lose the event it was
 * recording.
 */
export function redactValue(
  value: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
): unknown {
  if (value === null || value === undefined) return value;

  if (typeof value === "string") return scrubText(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "function" || typeof value === "symbol") return REDACTED;

  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    return {
      name: value.name,
      message: scrubText(value.message),
      ...("kind" in value ? { kind: String((value as { kind: unknown }).kind) } : {}),
    };
  }

  if (depth >= MAX_DEPTH) return "[truncated]";

  if (typeof value === "object") {
    // A cycle here would be an infinite walk, and the caller is usually already
    // handling a failure — the log line must not become the second one.
    if (seen.has(value)) return "[circular]";
    seen.add(value);

    if (Array.isArray(value)) {
      const kept = value
        .slice(0, MAX_ARRAY)
        .map((item) => redactValue(item, depth + 1, seen));
      return value.length > MAX_ARRAY
        ? [...kept, `[+${value.length - MAX_ARRAY} more]`]
        : kept;
    }

    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = isSensitiveKey(key) ? REDACTED : redactValue(item, depth + 1, seen);
    }
    return out;
  }

  return String(value);
}

/** {@link redactValue} over a log line's fields. */
export function redactFields(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const seen = new WeakSet<object>();
  for (const [key, value] of Object.entries(fields)) {
    out[key] = isSensitiveKey(key) ? REDACTED : redactValue(value, 0, seen);
  }
  return out;
}
