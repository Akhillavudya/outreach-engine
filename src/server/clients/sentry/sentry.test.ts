import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { REDACTED, REDACTED_EMAIL } from "@/server/observability/redact";

import type { HttpClient } from "../http";
import { parseDsn } from "./dsn";
import { buildEvent, encodeEnvelope, parseStack } from "./envelope";
import {
  captureException,
  createReporter,
  MAX_EVENTS_PER_WINDOW,
  resetSentry,
  WINDOW_MS,
} from "./index";

/**
 * The Sentry client, tested with no DSN, no key and no network — which is the
 * point of `docs/DECISIONS.md` D49 building it on `createHttpClient` instead of
 * taking the SDK.
 *
 * The most important test in this file is the first one. `SENTRY_DSN` unset is
 * the default configuration (`docs/FREE_TIER.md`), so the no-op path is the one
 * that runs on almost every developer machine and in CI, and a client that
 * quietly tried to reach the network there would be a hang in every test suite
 * in the repository.
 */

const DSN = "https://abc123@o42.ingest.sentry.io/1337";

/** Records requests instead of making them. */
function fakeClient(): HttpClient & { calls: { path: string; body?: string }[] } {
  const calls: { path: string; body?: string }[] = [];
  return {
    calls,
    async request(options) {
      calls.push({ path: options.path, body: options.body });
      return undefined as never;
    },
  };
}

function reporterWith(client: HttpClient, now?: () => number) {
  const dsn = parseDsn(DSN);
  if (!dsn) throw new Error("fixture DSN did not parse");
  return createReporter({ dsn, client, environment: "test", now });
}

describe("without a DSN", () => {
  const original = process.env.SENTRY_DSN;

  beforeEach(() => {
    delete process.env.SENTRY_DSN;
    resetSentry();
  });

  afterEach(() => {
    if (original === undefined) delete process.env.SENTRY_DSN;
    else process.env.SENTRY_DSN = original;
    resetSentry();
  });

  it("never touches the network", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    captureException(new Error("boom"));
    captureException("a message");

    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("does not throw, so a call site can report without a guard", () => {
    expect(() => captureException(new Error("boom"))).not.toThrow();
    expect(() => captureException(undefined)).not.toThrow();
  });
});

describe("parsing a DSN", () => {
  it("takes one apart into an endpoint and a key", () => {
    expect(parseDsn(DSN)).toEqual({
      endpoint: "https://o42.ingest.sentry.io/api/1337/envelope/",
      publicKey: "abc123",
      projectId: "1337",
      publicDsn: "https://o42.ingest.sentry.io/1337",
    });
  });

  it("refuses a value that is not one, rather than posting into the void", () => {
    // Each of these is a plausible typo, and each would otherwise fail at the
    // first exception of a deploy — when the DSN is not what anyone is looking at.
    expect(parseDsn("not a url")).toBeNull();
    expect(parseDsn("https://o42.ingest.sentry.io/1337")).toBeNull(); // no key
    expect(parseDsn("https://abc123@o42.ingest.sentry.io/")).toBeNull(); // no project
    expect(parseDsn("https://abc123@o42.ingest.sentry.io/notanumber")).toBeNull();
  });
});

describe("the event it builds", () => {
  it("carries the exception type, message and a stack", () => {
    const event = buildEvent(new TypeError("bad input"), {}, "production");
    const value = event.exception?.values[0];

    expect(value?.type).toBe("TypeError");
    expect(value?.value).toBe("bad input");
    expect(value?.stacktrace?.frames.length).toBeGreaterThan(0);
    expect(event.environment).toBe("production");
  });

  it("uses an id Sentry will accept", () => {
    // 32 hex characters, no dashes. The dashed uuid form is rejected.
    expect(buildEvent(new Error("x"), {}, "test").event_id).toMatch(/^[0-9a-f]{32}$/);
  });

  it("keeps the log line's words beside the exception", () => {
    // "job failed" plus a queue name groups better in Sentry than "fetch failed",
    // which every provider outage in the system produces identically.
    const event = buildEvent(
      new Error("fetch failed"),
      { message: "job failed" },
      "test",
    );
    expect(event.message?.formatted).toBe("job failed");
    expect(event.exception?.values[0]?.value).toBe("fetch failed");
  });

  it("orders stack frames oldest first, as Sentry expects", () => {
    const frames = parseStack(
      [
        "Error: boom",
        "    at inner (/app/src/a.ts:10:5)",
        "    at outer (/app/src/b.ts:20:9)",
      ].join("\n"),
    );

    expect(frames.map((f) => f.function)).toEqual(["outer", "inner"]);
  });

  it("marks dependency frames as not in_app", () => {
    const frames = parseStack("    at x (/app/node_modules/pg/lib/client.js:1:1)");
    expect(frames[0]?.in_app).toBe(false);
  });

  it("handles a frame with no function name", () => {
    const frames = parseStack("    at /app/src/a.ts:3:1");
    expect(frames[0]).toMatchObject({ filename: "/app/src/a.ts", lineno: 3, colno: 1 });
  });

  it("survives a value that is not an Error at all", () => {
    const event = buildEvent({ weird: true }, { message: "something threw" }, "test");
    expect(event.message?.formatted).toBe("something threw");
    expect(event.extra.cause).toEqual({ weird: true });
  });
});

describe("what leaves the process", () => {
  it("redacts personal data in tags", () => {
    const event = buildEvent(new Error("x"), { tags: { email: "a@b.test" } }, "test");
    expect(event.tags.email).toBe(REDACTED);
  });

  it("removes an address hiding in an error message", () => {
    const event = buildEvent(
      new Error("no mailbox for priya@northwind.test"),
      {},
      "test",
    );
    expect(event.exception?.values[0]?.value).toBe(`no mailbox for ${REDACTED_EMAIL}`);
  });

  it("moves structured tags to extra, since Sentry tags must be scalar", () => {
    const event = buildEvent(new Error("x"), { tags: { counts: { a: 1 } } }, "test");
    expect(event.tags.counts).toBeUndefined();
    expect(event.extra.counts).toEqual({ a: 1 });
  });

  it("writes an envelope Sentry can parse", () => {
    const dsn = parseDsn(DSN);
    if (!dsn) throw new Error("fixture DSN did not parse");

    const event = buildEvent(new Error("boom"), {}, "test");
    const lines = encodeEnvelope(event, dsn).trimEnd().split("\n");

    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ event_id: event.event_id });
    expect(JSON.parse(lines[1] ?? "")).toMatchObject({ type: "event" });
    expect(JSON.parse(lines[2] ?? "")).toMatchObject({ level: "error" });
  });

  it("does not put the secret key in the envelope header", () => {
    const dsn = parseDsn(DSN);
    if (!dsn) throw new Error("fixture DSN did not parse");
    const header = encodeEnvelope(buildEvent(new Error("x"), {}, "test"), dsn).split(
      "\n",
    )[0];
    expect(header).not.toContain("abc123");
  });
});

describe("the local rate limit", () => {
  it("stops a retry storm from spending a month of free-tier quota in an hour", () => {
    const client = fakeClient();
    const reporter = reporterWith(client);

    for (let i = 0; i < MAX_EVENTS_PER_WINDOW + 25; i += 1) {
      reporter.capture(new Error(`failure ${i}`));
    }

    expect(client.calls).toHaveLength(MAX_EVENTS_PER_WINDOW);
    expect(reporter.dropped()).toBe(25);
  });

  it("opens a fresh allowance in the next window", () => {
    const client = fakeClient();
    let clock = 1_000_000;
    const reporter = reporterWith(client, () => clock);

    for (let i = 0; i < MAX_EVENTS_PER_WINDOW + 5; i += 1)
      reporter.capture(new Error("x"));
    expect(client.calls).toHaveLength(MAX_EVENTS_PER_WINDOW);

    clock += WINDOW_MS;
    reporter.capture(new Error("later"));

    expect(client.calls).toHaveLength(MAX_EVENTS_PER_WINDOW + 1);
    expect(reporter.dropped()).toBe(0);
  });
});

describe("failure of the reporter itself", () => {
  it("is swallowed, because there is nowhere left to report it", async () => {
    const failing: HttpClient = {
      request: () => Promise.reject(new Error("sentry is down")),
    };
    const reporter = reporterWith(failing);

    expect(() => reporter.capture(new Error("the real problem"))).not.toThrow();
    await expect(reporter.flush()).resolves.toBeUndefined();
  });

  it("returns before the request settles, so no call site can be slowed by it", async () => {
    // A Sentry that accepts the connection and then never answers is the shape
    // of outage that would otherwise add the client's full timeout to every
    // request that logged an error.
    let release = (): void => {};
    const hanging: HttpClient = {
      request: <T>() =>
        new Promise<T>((resolve) => {
          release = () => resolve(undefined as T);
        }),
    };
    const reporter = reporterWith(hanging);

    const before = Date.now();
    reporter.capture(new Error("x"));
    expect(Date.now() - before).toBeLessThan(50);

    release();
    await reporter.flush();
  });
});
