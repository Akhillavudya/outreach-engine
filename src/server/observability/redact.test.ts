import { describe, expect, it } from "vitest";

import {
  isSensitiveKey,
  REDACTED,
  REDACTED_EMAIL,
  redactFields,
  redactValue,
  scrubText,
} from "./redact";

/**
 * §8 Phase 10's "no PII", proven rather than asserted in a comment.
 *
 * These tests are written from the direction of the failure they prevent: a
 * lead's address in a log aggregator is a copy of personal data outside §3.2's
 * purge, in a system with no delete button and no `workspaceId` filter. So each
 * case is a way that could happen, not a way the function is meant to work.
 */

describe("keys that name personal data", () => {
  it("catches every spelling of an address column in this schema", () => {
    for (const key of [
      "email",
      "leadEmail",
      "attendeeEmail",
      "fromEmail",
      "toEmail",
      "EMAIL",
    ]) {
      expect(isSensitiveKey(key)).toBe(true);
    }
  });

  it("catches message content and credentials", () => {
    for (const key of [
      "subject",
      "body",
      "bodyHtml",
      "bodyText",
      "snippet",
      "notes",
      "rawCsv",
      "payload",
      "accessToken",
      "refreshToken",
      "apiKey",
      "authorization",
      "cookie",
    ]) {
      expect(isSensitiveKey(key)).toBe(true);
    }
  });

  it("leaves the fields that make a log line worth reading", () => {
    // If these were redacted the logs would be unreadable, which is its own
    // kind of failure — an unreadable log is one nobody checks.
    for (const key of [
      "leadId",
      "workspaceId",
      "mailboxId",
      "campaignId",
      "queue",
      "jobId",
      "requestId",
      "status",
      "ms",
      "name",
      "message",
    ]) {
      expect(isSensitiveKey(key)).toBe(false);
    }
  });
});

describe("addresses surviving under an innocent key", () => {
  it("removes one from free text", () => {
    expect(scrubText("could not deliver to priya@northwind.test today")).toBe(
      `could not deliver to ${REDACTED_EMAIL} today`,
    );
  });

  it("removes one from a provider's error message", () => {
    // The case the key list cannot predict, and where Google actually puts them.
    const fields = redactFields({
      err: { name: "GmailError", message: "Invalid to header: arjun@acme.test" },
    });
    expect(JSON.stringify(fields)).not.toContain("arjun@acme.test");
    expect(JSON.stringify(fields)).toContain("Invalid to header");
  });

  it("removes every address in a line, not only the first", () => {
    const out = scrubText("from a@b.test to c@d.test");
    expect(out).toBe(`from ${REDACTED_EMAIL} to ${REDACTED_EMAIL}`);
  });

  it("leaves text that merely contains an at sign", () => {
    expect(scrubText("retry @ 5s")).toBe("retry @ 5s");
  });
});

describe("nested values", () => {
  it("redacts a sensitive key however deep it is", () => {
    const out = redactFields({
      job: "message.send",
      message: { id: "m1", lead: { id: "l1", email: "x@y.test" } },
    });

    expect(out).toEqual({
      job: "message.send",
      message: { id: "m1", lead: { id: "l1", email: REDACTED } },
    });
  });

  it("removes a whole structure rather than walking into it", () => {
    // A Gmail payload under `raw` holds addresses under key names this list has
    // never seen. Dropping the container is the only reliable answer.
    const out = redactFields({ raw: { headers: { To: "someone@somewhere.test" } } });
    expect(out.raw).toBe(REDACTED);
  });

  it("survives a cycle instead of hanging", () => {
    const cyclic: Record<string, unknown> = { id: "a" };
    cyclic.self = cyclic;

    expect(() => redactFields({ cyclic })).not.toThrow();
    expect(JSON.stringify(redactFields({ cyclic }))).toContain("[circular]");
  });

  it("stops at a depth limit rather than serialising an unbounded tree", () => {
    let deep: Record<string, unknown> = { end: "here" };
    for (let i = 0; i < 20; i += 1) deep = { next: deep };

    expect(JSON.stringify(redactFields({ deep }))).toContain("[truncated]");
  });

  it("summarises a long array instead of writing all of it", () => {
    const out = redactValue(Array.from({ length: 120 }, (_, i) => i));
    expect(Array.isArray(out)).toBe(true);
    expect(out).toHaveLength(51);
    expect((out as unknown[])[50]).toBe("[+70 more]");
  });
});

describe("values a JSON serialiser would choke on", () => {
  it("keeps an Error readable", () => {
    const error = new TypeError("bad input");
    expect(redactValue(error)).toEqual({ name: "TypeError", message: "bad input" });
  });

  it("keeps an HttpError's kind, which is what the call sites branch on", () => {
    const error = Object.assign(new Error("boom"), { kind: "rate_limited" });
    expect(redactValue(error)).toEqual({
      name: "Error",
      message: "boom",
      kind: "rate_limited",
    });
  });

  it("renders a Date rather than an empty object", () => {
    const at = new Date("2026-08-04T09:00:00.000Z");
    expect(redactValue(at)).toBe("2026-08-04T09:00:00.000Z");
  });

  it("does not throw on a bigint", () => {
    expect(redactValue(10n)).toBe("10");
  });
});
