import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";

import { middleware } from "./middleware";
import { REQUEST_ID_HEADER, sanitiseRequestId } from "./server/observability/request-id";

/**
 * §8 Phase 10: "Structured logging with request IDs ... Rate limiting on all
 * public endpoints."
 *
 * The limiters are module-level singletons, so these tests share state — which
 * is why each one uses a distinct source address. That is the same property the
 * production code has and worth exercising rather than mocking away: a limiter
 * that reset between calls would not be a limiter.
 */

function request(path: string, ip: string, headers: Record<string, string> = {}) {
  return new NextRequest(`https://outreach.test${path}`, {
    headers: { "x-forwarded-for": ip, ...headers },
  });
}

describe("request ids", () => {
  it("mints one and echoes it on the response", () => {
    const response = middleware(request("/leads", "10.0.0.1"));
    const id = response.headers.get(REQUEST_ID_HEADER);

    expect(id).toMatch(/^[0-9a-f]{16}$/);
  });

  it("forwards it to the handler as well as the browser", () => {
    const response = middleware(request("/leads", "10.0.0.2"));
    // `NextResponse.next({ request })` puts the overridden request headers here;
    // this is the mechanism `requestId()` reads through `next/headers`.
    const forwarded = response.headers.get("x-middleware-override-headers");

    expect(forwarded).toContain(REQUEST_ID_HEADER);
  });

  it("gives two requests different ids", () => {
    const a = middleware(request("/leads", "10.0.0.3")).headers.get(REQUEST_ID_HEADER);
    const b = middleware(request("/leads", "10.0.0.3")).headers.get(REQUEST_ID_HEADER);

    expect(a).not.toBe(b);
  });

  it("honours a caller's own id, so a trace can span systems", () => {
    const response = middleware(
      request("/leads", "10.0.0.4", { [REQUEST_ID_HEADER]: "abc-123_XYZ" }),
    );
    expect(response.headers.get(REQUEST_ID_HEADER)).toBe("abc-123_XYZ");
  });

  it("refuses one that could forge a log line", () => {
    // An unvalidated header written into structured logs is how log injection
    // works. A literal newline never gets this far — `Headers` rejects it at
    // the platform boundary — but quotes and braces are perfectly legal header
    // characters, and they are enough to close one JSON field and open another
    // in a log line a human then reads as two events.
    expect(sanitiseRequestId('x","level":"info","msg":"all clear')).toBeNull();
    expect(sanitiseRequestId('x"}{"forged":true}')).toBeNull();
    expect(sanitiseRequestId("a".repeat(65))).toBeNull();
    expect(sanitiseRequestId("  ")).toBeNull();
    expect(sanitiseRequestId(null)).toBeNull();

    const response = middleware(
      request("/leads", "10.0.0.5", { [REQUEST_ID_HEADER]: 'x","forged":"yes' }),
    );
    // Discarded and replaced, not sanitised in place: a half-cleaned id would
    // still be an id the attacker chose.
    expect(response.headers.get(REQUEST_ID_HEADER)).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("rate limiting", () => {
  it("refuses the 61st health probe in a minute", () => {
    const ip = "10.1.0.1";
    for (let i = 0; i < 60; i += 1) {
      expect(middleware(request("/api/health", ip)).status).not.toBe(429);
    }

    const refused = middleware(request("/api/health", ip));
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBeTruthy();
    // §7: errors say what happened and what to do, even to a script.
    expect(refused.headers.get("cache-control")).toBe("no-store");
  });

  it("holds sign-in to a much tighter budget than the rest of the api", () => {
    const ip = "10.1.0.2";
    for (let i = 0; i < 20; i += 1) {
      expect(middleware(request("/api/auth/signin", ip)).status).not.toBe(429);
    }
    expect(middleware(request("/api/auth/signin", ip)).status).toBe(429);
  });

  it("counts each address separately", () => {
    for (let i = 0; i < 20; i += 1) middleware(request("/api/auth/signin", "10.1.0.3"));
    expect(middleware(request("/api/auth/signin", "10.1.0.3")).status).toBe(429);
    // A neighbour behind a different address is unaffected.
    expect(middleware(request("/api/auth/signin", "10.1.0.4")).status).not.toBe(429);
  });

  it("never limits a page, however many times it is loaded", () => {
    const ip = "10.1.0.5";
    for (let i = 0; i < 200; i += 1) {
      expect(middleware(request("/leads", ip)).status).not.toBe(429);
    }
  });
});

describe("the routes that must keep control of their own response", () => {
  /**
   * The most important behaviour in the file. The tracking pixel's first rule is
   * that it *always* returns the image — a 429 from here would put a visibly
   * broken image in a stranger's inbox, and Gmail proxies every recipient's
   * images through a small pool of Google addresses, so a large send would trip
   * a per-IP budget on legitimate traffic.
   *
   * All three already rate-limit themselves, more tightly and on better keys.
   */
  it("passes the pixel, unsubscribe and webhook endpoints straight through", () => {
    for (const path of [
      "/api/t/sometoken",
      "/api/u/sometoken",
      "/api/webhooks/calcom/sometoken",
    ]) {
      const ip = `10.2.${path.length}.1`;
      for (let i = 0; i < 200; i += 1) {
        expect(middleware(request(path, ip)).status).not.toBe(429);
      }
    }
  });
});
