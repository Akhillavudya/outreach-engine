/**
 * The Gemini key pool: parsing the configured keys, and remembering which of
 * them are currently out of quota.
 *
 * ## Why a pool at all
 *
 * Google AI Studio's free tier caps *requests per day* per project, not just
 * per minute. A per-minute cap is something a retry policy can solve, and
 * `createHttpClient` already does. A daily cap is not: once it is hit, every
 * generation for the rest of the day fails no matter how long the worker waits,
 * and the campaign silently stops writing emails. The only remedy is a key from
 * a different project, so the provider is given several and moves down the list.
 *
 * ## Why the state is module-level
 *
 * `createLlmProvider()` is called per job, so a cooldown held in a provider
 * closure would be forgotten between jobs — every job would spend its first
 * call rediscovering that key 1 is exhausted, which on a 21-lead campaign is 21
 * wasted round-trips and 21 entries of quota noise. The map below outlives
 * individual providers and lives as long as the worker process, which is the
 * span over which "key 1 is done for today" stays true.
 *
 * It is deliberately *only* in memory. Persisting it would mean a restart
 * inherits a cooldown that may no longer apply, and the cost of rediscovering
 * an exhausted key is one request.
 */

/** How long a key is parked when Google reports a *daily* quota exhaustion. */
const DAILY_COOLDOWN_MS = 6 * 60 * 60 * 1000;

/**
 * How long a key is parked for a quota error that is not identifiably daily.
 *
 * Short, because the likeliest cause is the per-minute cap: the pool should
 * come back to this key soon rather than writing it off for hours on the
 * strength of a guess.
 */
const SHORT_COOLDOWN_MS = 90 * 1000;

interface Parked {
  until: number;
  reason: string;
}

/** Keyed by the API key itself; values never contain the key. */
const parked = new Map<string, Parked>();

/**
 * Commas, whitespace and newlines all separate keys, so a block pasted out of a
 * password manager and a single `.env` line both work.
 */
function splitKeys(value: string): string[] {
  return value.split(/[\s,]+/);
}

/**
 * Splits a configured key list.
 *
 * **Both** variables are split, not just `GEMINI_API_KEYS`. Pasting the whole
 * pool into the singular `GEMINI_API_KEY` is the obvious thing to do and was
 * the first thing that actually happened; treating that as one key produced a
 * single 215-character credential that Google rejects, with nothing in the
 * message to say why. No real key contains a comma or a space, so splitting
 * the primary cannot break a correctly-set one.
 *
 * Order is preserved and duplicates are dropped: a key repeated between
 * `GEMINI_API_KEY` and `GEMINI_API_KEYS` would otherwise be tried twice in a
 * row and park twice.
 */
export function parseGeminiKeys(
  primary: string | undefined,
  list: string | undefined,
): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [primary ?? "", list ?? ""].flatMap(splitKeys)) {
    const key = raw.trim();
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

/**
 * A key with its secret hidden, for logs and error messages.
 *
 * Shows the position and the last four characters: enough for the operator to
 * tell which of their six keys is the one that ran out, and not enough to use.
 */
export function maskKey(key: string, index: number): string {
  const tail = key.length <= 4 ? "" : key.slice(-4);
  return `key ${index + 1} (…${tail})`;
}

/** Whether this key is currently parked. Expired entries are cleared. */
export function isParked(key: string, now = Date.now()): boolean {
  const entry = parked.get(key);
  if (!entry) return false;
  if (entry.until <= now) {
    parked.delete(key);
    return false;
  }
  return true;
}

/**
 * Parks a key after a quota failure.
 *
 * `retryAfterMs` from Google's own `Retry-After` wins when present, because it
 * is the only authoritative statement about when the key works again. Failing
 * that, the error body decides: Google names the exceeded quota in it, and the
 * daily ones say so (`GenerateRequestsPerDayPerProjectPerModel`). Anything
 * unrecognised gets the short cooldown — guessing "exhausted for the day" from
 * an unknown body would take a usable key out of service for hours.
 */
export function parkKey(
  key: string,
  options: { body?: string; retryAfterMs?: number; now?: number },
): { cooldownMs: number; daily: boolean } {
  const now = options.now ?? Date.now();
  const daily = /per\s*day|perday|daily/i.test(options.body ?? "");
  const cooldownMs =
    options.retryAfterMs && options.retryAfterMs > 0
      ? options.retryAfterMs
      : daily
        ? DAILY_COOLDOWN_MS
        : SHORT_COOLDOWN_MS;
  parked.set(key, {
    until: now + cooldownMs,
    reason: daily ? "daily quota" : "rate limit",
  });
  return { cooldownMs, daily };
}

/** Drops a key from the pool for the life of the process. */
export function retireKey(key: string): void {
  parked.set(key, {
    until: Number.POSITIVE_INFINITY,
    reason: "rejected by Google",
  });
}

/** Test seam. Not called in production. */
export function resetKeyPool(): void {
  parked.clear();
}
