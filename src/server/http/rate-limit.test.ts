import { describe, expect, it } from "vitest";

import { clientIp, createRateLimiter } from "./rate-limit";

/**
 * The limiter guards two endpoints that are reachable from the open internet
 * with nothing but a signed URL. The properties that matter are that the window
 * genuinely slides (a fixed bucket would let 2× the limit through across a
 * boundary), and that memory stays bounded when the key space does not.
 */

function fakeClock(start = 1_000_000) {
  let current = start;
  return {
    now: () => current,
    advance(ms: number) {
      current += ms;
    },
  };
}

describe("createRateLimiter", () => {
  it("allows up to the limit and refuses the next request", () => {
    const clock = fakeClock();
    const limiter = createRateLimiter({ limit: 3, windowMs: 1000, now: clock.now });

    expect(limiter.check("a")).toEqual({
      allowed: true,
      remaining: 2,
      retryAfterSeconds: 0,
    });
    expect(limiter.check("a").remaining).toBe(1);
    expect(limiter.check("a").remaining).toBe(0);

    const refused = limiter.check("a");
    expect(refused.allowed).toBe(false);
    expect(refused.remaining).toBe(0);
    expect(refused.retryAfterSeconds).toBe(1);
  });

  it("keys are independent", () => {
    const limiter = createRateLimiter({ limit: 1, windowMs: 1000, now: fakeClock().now });

    expect(limiter.check("a").allowed).toBe(true);
    expect(limiter.check("b").allowed).toBe(true);
    expect(limiter.check("a").allowed).toBe(false);
  });

  it("slides: an old hit ages out one at a time, not all at once", () => {
    const clock = fakeClock();
    const limiter = createRateLimiter({ limit: 2, windowMs: 1000, now: clock.now });

    limiter.check("a"); // t=0
    clock.advance(600);
    limiter.check("a"); // t=600
    expect(limiter.check("a").allowed).toBe(false);

    // t=1001: only the first hit has expired, so exactly one slot opens. A
    // fixed window would have released both here and permitted a 2x burst.
    clock.advance(401);
    expect(limiter.check("a").allowed).toBe(true);
    expect(limiter.check("a").allowed).toBe(false);
  });

  it("reports how long until the window opens", () => {
    const clock = fakeClock();
    const limiter = createRateLimiter({ limit: 1, windowMs: 10_000, now: clock.now });

    limiter.check("a");
    clock.advance(2_500);

    // 7.5s remain; a caller told "7" would come back too early, so it rounds up.
    expect(limiter.check("a").retryAfterSeconds).toBe(8);
  });

  it("never reports a retry of zero seconds while refusing", () => {
    const clock = fakeClock();
    const limiter = createRateLimiter({ limit: 1, windowMs: 100, now: clock.now });

    limiter.check("a");
    clock.advance(99);

    const refused = limiter.check("a");
    expect(refused.allowed).toBe(false);
    // Sub-second, but `Retry-After: 0` invites an immediate retry that is
    // guaranteed to be refused again.
    expect(refused.retryAfterSeconds).toBe(1);
  });

  it("bounds memory by evicting expired keys first", () => {
    const clock = fakeClock();
    const limiter = createRateLimiter({
      limit: 5,
      windowMs: 1000,
      maxKeys: 3,
      now: clock.now,
    });

    for (const key of ["a", "b", "c"]) limiter.check(key);
    expect(limiter.size()).toBe(3);

    clock.advance(2000);
    limiter.check("d");

    // The three expired keys were reaped rather than the newest one dropped.
    expect(limiter.size()).toBe(1);
    expect(limiter.check("d").remaining).toBe(3);
  });

  it("evicts least-recently-used when nothing has expired", () => {
    const clock = fakeClock();
    const limiter = createRateLimiter({
      limit: 5,
      windowMs: 60_000,
      maxKeys: 2,
      now: clock.now,
    });

    limiter.check("a");
    clock.advance(1);
    limiter.check("b");
    clock.advance(1);
    limiter.check("a"); // "a" is now the most recent
    clock.advance(1);
    limiter.check("c");

    expect(limiter.size()).toBe(2);
    // "b" was the least recently used, so it lost its history and starts over.
    expect(limiter.check("b").remaining).toBe(4);
  });

  it("evicts an idle key before one that is at its limit", () => {
    const clock = fakeClock();
    const limiter = createRateLimiter({
      limit: 2,
      windowMs: 60_000,
      maxKeys: 2,
      now: clock.now,
    });

    limiter.check("flooder");
    limiter.check("flooder");
    expect(limiter.check("flooder").allowed).toBe(false);

    // A flood of throwaway keys must not push the flooder out and hand it a
    // fresh allowance — that would be the cheapest way to defeat the limiter.
    clock.advance(1);
    limiter.check("x");
    clock.advance(1);
    limiter.check("y");

    expect(limiter.check("flooder").allowed).toBe(false);
  });

  it("still evicts when every key is at its limit, rather than growing", () => {
    const clock = fakeClock();
    const limiter = createRateLimiter({
      limit: 1,
      windowMs: 60_000,
      maxKeys: 2,
      now: clock.now,
    });

    for (const key of ["a", "b", "c", "d", "e"]) {
      limiter.check(key);
      clock.advance(1);
    }

    // Precision is given up before memory is: an unbounded limiter is the
    // denial of service it exists to prevent.
    expect(limiter.size()).toBe(2);
  });

  it("reset clears every key", () => {
    const limiter = createRateLimiter({ limit: 1, windowMs: 1000 });

    limiter.check("a");
    expect(limiter.check("a").allowed).toBe(false);

    limiter.reset();
    expect(limiter.size()).toBe(0);
    expect(limiter.check("a").allowed).toBe(true);
  });
});

describe("clientIp", () => {
  function request(headers: Record<string, string>): Request {
    return new Request("https://example.com/api/t/x.gif", { headers });
  }

  it("takes the leftmost x-forwarded-for entry", () => {
    expect(clientIp(request({ "x-forwarded-for": "203.0.113.7, 70.41.3.18" }))).toBe(
      "203.0.113.7",
    );
  });

  it("trims whitespace", () => {
    expect(clientIp(request({ "x-forwarded-for": "  203.0.113.7  " }))).toBe(
      "203.0.113.7",
    );
  });

  it("falls back to x-real-ip", () => {
    expect(clientIp(request({ "x-real-ip": "198.51.100.4" }))).toBe("198.51.100.4");
  });

  it("degrades to one shared bucket rather than to no limit", () => {
    // The safe direction: an unidentifiable caller is limited more, not less.
    expect(clientIp(request({}))).toBe("unknown");
    expect(clientIp(request({ "x-forwarded-for": "  ,  " }))).toBe("unknown");
  });
});
