/**
 * Request ids — `PLAN.md` §8 Phase 10: "Structured logging with request IDs."
 *
 * The id is minted in `src/middleware.ts` and travels as a header, which is
 * what makes it readable from all three places the app runs code: a React
 * Server Component, a route handler, and a Server Action. `AsyncLocalStorage`
 * would have been the other option and does not survive the edge/node boundary
 * that middleware sits on.
 *
 * It is also set on the *response*, deliberately. When the operator says "the
 * leads page broke just now", the id is in their browser's network tab, and
 * that turns an unsearchable report into one `grep`.
 *
 * **This module is deliberately dependency-free.** `middleware.ts` runs on the
 * edge runtime, where `server-only` and `next/headers` do not belong; the half
 * that reads the id back inside a request lives in `./request-context.ts`.
 */

export const REQUEST_ID_HEADER = "x-request-id";

/** Hex characters in a generated id. Short enough to read aloud, wide enough not to collide. */
const ID_LENGTH = 16;

/**
 * A fresh id.
 *
 * Not a uuid: this is never stored, never a key, and only ever has to be unique
 * among the requests in a log window. Sixteen hex characters is 64 bits, which
 * is far more than that needs, and it is a third the length of a uuid in every
 * log line that carries it.
 */
export function newRequestId(): string {
  const bytes = new Uint8Array(ID_LENGTH / 2);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * An incoming id, if it is one we are willing to echo.
 *
 * A client can send `x-request-id`, and being able to correlate a trace end to
 * end is exactly why that is worth honouring. But the value ends up in log
 * lines, so it is bounded and restricted to characters that cannot forge a line
 * break or smuggle JSON into a field — an unvalidated header written into a
 * structured log is how log injection works.
 */
export function sanitiseRequestId(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return null;
  return /^[A-Za-z0-9_-]+$/.test(trimmed) ? trimmed : null;
}
