/**
 * A fixed-memory sliding-window rate limiter for the two endpoints that are
 * reachable without a session — `PLAN.md` §8 Phase 5: "Tracking pixel endpoint
 * (rate-limited, opt-in per campaign)."
 *
 * Both public routes verify an HMAC before they touch the database, so a forged
 * token is already cheap to reject. The limiter exists for the other shape of
 * abuse: a *valid* token, replayed. A tracking pixel URL is visible in the mail
 * source of every recipient, and one that is fetched in a loop would otherwise
 * turn into an unbounded stream of writes against `email_events`.
 *
 * Deliberately in-process, not Redis. This is a single-operator system running
 * as one app instance (§1), and a shared store would be a second piece of
 * infrastructure to run, monitor and pay for in order to rate-limit traffic that
 * one process already sees all of. The trade-off is explicit: **behind more than
 * one instance the effective limit multiplies by the instance count.** That is
 * acceptable for a request that is cheap and idempotent, and it is the reason
 * the limiter is not used for anything that spends money or sends mail.
 *
 * Memory is bounded by `maxKeys` with the oldest keys evicted first, so a
 * request-per-address flood cannot grow the heap without limit — an attacker
 * who cycles source addresses evicts their own entries rather than ours.
 */

export interface RateLimitResult {
  allowed: boolean;
  /** Requests left in the current window. Zero once refused. */
  remaining: number;
  /** Whole seconds until the oldest hit ages out. `0` while allowed. */
  retryAfterSeconds: number;
}

export interface RateLimiter {
  check(key: string): RateLimitResult;
  /** Test hook, and the way a long-lived process drops a stale population. */
  reset(): void;
  /** Number of tracked keys. Exposed for tests and for `/api/health`. */
  size(): number;
}

export interface RateLimiterOptions {
  /** Requests permitted per window. */
  limit: number;
  windowMs: number;
  /**
   * Ceiling on tracked keys. Reached only under a distributed flood; the
   * default holds a few megabytes at most.
   */
  maxKeys?: number;
  /** Injected in tests. */
  now?: () => number;
}

const DEFAULT_MAX_KEYS = 10_000;

/**
 * Hit timestamps per key, oldest first.
 *
 * A `Map` preserves insertion order, which is what makes eviction O(1) without
 * a second structure: the first key the iterator yields is the least recently
 * *created* entry, and entries are re-inserted on every hit so the order is
 * also least-recently-used.
 */
type Buckets = Map<string, number[]>;

export function createRateLimiter(options: RateLimiterOptions): RateLimiter {
  const { limit, windowMs } = options;
  const maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS;
  const clock = options.now ?? Date.now;
  const buckets: Buckets = new Map();

  function evictIfNeeded(): void {
    if (buckets.size <= maxKeys) return;

    // Drop expired entries first — under normal traffic this is the whole job,
    // and it keeps a burst from evicting keys that are still being counted.
    const cutoff = clock() - windowMs;
    for (const [key, hits] of buckets) {
      const last = hits[hits.length - 1];
      if (last === undefined || last <= cutoff) buckets.delete(key);
    }

    // Still over. Eviction hands whoever is dropped a fresh allowance, so the
    // order matters: prefer keys that are *below* the limit. A key sitting at
    // its ceiling is the one actively being refused, and evicting that one is
    // how a flood of throwaway keys would buy an attacker a reset.
    for (const [key, hits] of buckets) {
      if (buckets.size <= maxKeys) break;
      if (hits.length >= limit) continue;
      buckets.delete(key);
    }

    // Everything left is at the limit. Bounded memory wins over precision —
    // least-recently-used goes, because refusing to evict at all is how a
    // limiter becomes the denial of service it was meant to prevent.
    for (const key of buckets.keys()) {
      if (buckets.size <= maxKeys) break;
      buckets.delete(key);
    }
  }

  return {
    check(key) {
      const now = clock();
      const cutoff = now - windowMs;

      const previous = buckets.get(key) ?? [];
      // Timestamps are appended in order, so the survivors are a suffix.
      let first = 0;
      while (first < previous.length && (previous[first] ?? 0) <= cutoff) first += 1;
      const hits = first === 0 ? previous : previous.slice(first);

      if (hits.length >= limit) {
        // Re-insert so a caller who keeps hitting the limit stays "recent" and
        // is not evicted into a fresh allowance.
        buckets.delete(key);
        buckets.set(key, hits);
        const oldest = hits[0] ?? now;
        return {
          allowed: false,
          remaining: 0,
          retryAfterSeconds: Math.max(1, Math.ceil((oldest + windowMs - now) / 1000)),
        };
      }

      hits.push(now);
      buckets.delete(key);
      buckets.set(key, hits);
      evictIfNeeded();

      return { allowed: true, remaining: limit - hits.length, retryAfterSeconds: 0 };
    },

    reset() {
      buckets.clear();
    },

    size() {
      return buckets.size;
    },
  };
}

/**
 * The caller's address, as well as it can be known.
 *
 * `x-forwarded-for` is trusted because the app is expected to run behind a
 * proxy that sets it (§1: Vercel or a single container behind one). The
 * *leftmost* entry is the client; entries to the right are the proxies. A
 * client can forge that value, which is precisely why this key is only ever
 * used to rate-limit, never to authorise or to identify.
 *
 * Falls back to a single shared bucket rather than to "unlimited" — a proxy
 * that stops setting the header must degrade to a stricter limit, not to none.
 */
export function clientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  const first = forwarded?.split(",")[0]?.trim();
  if (first) return first;

  return request.headers.get("x-real-ip")?.trim() || "unknown";
}
