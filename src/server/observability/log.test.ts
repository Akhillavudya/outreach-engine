import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { REDACTED, REDACTED_EMAIL } from "./redact";
import { createLogger, errorFields } from "./log";

/**
 * The logger, checked on the two properties Phase 10 added to it: every line is
 * redacted, and `error` is also an alert.
 *
 * Output is captured off `process.stdout` / `process.stderr` rather than off a
 * mocked internal, because the contract is the *bytes* — a log aggregator reads
 * one JSON object per line and nothing else, and a line that fails to stringify
 * is an event that silently never happened.
 */

let out: string[];
let err: string[];

beforeEach(() => {
  out = [];
  err = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function lines(captured: string[]): Record<string, unknown>[] {
  return captured
    .join("")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line): Record<string, unknown> => JSON.parse(line));
}

describe("the shape of a line", () => {
  it("is one JSON object with level, time and msg", () => {
    createLogger("app").info("something happened", { leadId: "l1" });

    const [line] = lines(out);
    expect(line).toMatchObject({
      level: "info",
      msg: "something happened",
      service: "app",
      leadId: "l1",
    });
    expect(typeof line?.time).toBe("string");
  });

  it("sends warnings and below to stdout, errors and above to stderr", () => {
    const log = createLogger("worker");
    log.info("fine");
    log.warn("odd");
    log.error("broken");

    expect(lines(out).map((l) => l.level)).toEqual(["info", "warn"]);
    expect(lines(err).map((l) => l.level)).toEqual(["error"]);
  });

  it("merges a child's bound fields into every line", () => {
    createLogger("worker").child({ queue: "message.send", jobId: "j1" }).info("started");

    expect(lines(out)[0]).toMatchObject({ queue: "message.send", jobId: "j1" });
  });
});

describe("no PII, whatever the caller passes", () => {
  it("redacts a sensitive field the call site should not have logged", () => {
    createLogger("app").info("sent", { leadId: "l1", email: "priya@northwind.test" });

    const [line] = lines(out);
    expect(line?.email).toBe(REDACTED);
    expect(line?.leadId).toBe("l1");
  });

  it("removes an address from the message itself", () => {
    createLogger("app").info("could not reach arjun@acme.test");
    expect(lines(out)[0]?.msg).toBe(`could not reach ${REDACTED_EMAIL}`);
  });

  it("never emits a line that is not valid JSON", () => {
    const cyclic: Record<string, unknown> = { id: "a" };
    cyclic.self = cyclic;

    expect(() => createLogger("app").info("cyclic", { cyclic })).not.toThrow();
    expect(() => lines(out)).not.toThrow();
  });
});

describe("errorFields", () => {
  it("keeps the name, message and kind but not the stack", () => {
    const cause = Object.assign(new Error("rate limited"), { kind: "rate_limited" });
    expect(errorFields(cause)).toEqual({
      err: { name: "Error", message: "rate limited", kind: "rate_limited" },
    });
  });

  it("copes with something that was thrown but is not an Error", () => {
    expect(errorFields("just a string")).toEqual({ err: { message: "just a string" } });
  });
});

describe("the reserved `cause` field", () => {
  it("does not appear in the log line, because `err` already carries it", () => {
    const cause = new Error("boom");
    createLogger("worker").error("job failed", {
      jobId: "j1",
      cause,
      ...errorFields(cause),
    });

    const [line] = lines(err);
    expect(line?.cause).toBeUndefined();
    expect(line?.err).toEqual({ name: "Error", message: "boom" });
    expect(line?.jobId).toBe("j1");
  });
});
