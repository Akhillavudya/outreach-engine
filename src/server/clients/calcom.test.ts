import { createHmac } from "node:crypto";

import { describe, expect, it } from "vitest";

import { calcomEventKey, parseCalcomWebhook, verifyCalcomSignature } from "./calcom";

const SECRET = "a-shared-secret";

function sign(body: string, secret = SECRET): string {
  return createHmac("sha256", secret).update(body, "utf8").digest("hex");
}

function bookingBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    triggerEvent: "BOOKING_CREATED",
    createdAt: "2026-08-04T09:00:00.000Z",
    payload: {
      uid: "bk_abc123",
      title: "30 min intro between Akhil and Sam",
      startTime: "2026-08-06T13:00:00.000Z",
      endTime: "2026-08-06T13:30:00.000Z",
      attendees: [{ email: "Sam@Acme.com", name: "Sam", timeZone: "Europe/London" }],
      metadata: { ref: "b~token~here.sig" },
      ...overrides,
    },
  });
}

describe("verifyCalcomSignature", () => {
  it("accepts a body signed with the shared secret", () => {
    const body = bookingBody();
    expect(verifyCalcomSignature(body, sign(body), SECRET)).toBe(true);
  });

  it("rejects a body that was altered after signing", () => {
    const signature = sign(bookingBody());
    const tampered = bookingBody({ uid: "bk_someone_elses" });
    expect(verifyCalcomSignature(tampered, signature, SECRET)).toBe(false);
  });

  it("rejects a signature made with a different secret", () => {
    const body = bookingBody();
    expect(verifyCalcomSignature(body, sign(body, "not-the-secret"), SECRET)).toBe(false);
  });

  it("rejects a missing header without throwing", () => {
    expect(verifyCalcomSignature(bookingBody(), null, SECRET)).toBe(false);
  });

  it("rejects a header of the wrong length without throwing", () => {
    // `timingSafeEqual` throws on unequal lengths, and a forged signature of the
    // wrong length is exactly what arrives on a public endpoint.
    expect(verifyCalcomSignature(bookingBody(), "abcd", SECRET)).toBe(false);
    expect(verifyCalcomSignature(bookingBody(), "not-hex-at-all", SECRET)).toBe(false);
  });
});

describe("calcomEventKey", () => {
  it("is stable across identical deliveries", () => {
    const body = bookingBody();
    expect(calcomEventKey("BOOKING_CREATED", "bk_abc123", body)).toBe(
      calcomEventKey("BOOKING_CREATED", "bk_abc123", body),
    );
  });

  it("differs when the trigger differs for the same booking", () => {
    const body = bookingBody();
    expect(calcomEventKey("BOOKING_CREATED", "bk_abc123", body)).not.toBe(
      calcomEventKey("BOOKING_CANCELLED", "bk_abc123", body),
    );
  });

  it("differs when the body differs", () => {
    expect(calcomEventKey("BOOKING_CREATED", "bk_abc123", bookingBody())).not.toBe(
      calcomEventKey(
        "BOOKING_CREATED",
        "bk_abc123",
        bookingBody({ startTime: "2026-08-07T13:00:00.000Z" }),
      ),
    );
  });

  it("keeps the trigger and uid legible in front of the hash", () => {
    const key = calcomEventKey("BOOKING_CREATED", "bk_abc123", bookingBody());
    expect(key.startsWith("BOOKING_CREATED:bk_abc123:")).toBe(true);
  });
});

describe("parseCalcomWebhook", () => {
  it("reads a booking, lowercasing the attendee address", () => {
    const parsed = parseCalcomWebhook(JSON.parse(bookingBody()));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.event.kind).toBe("booked");
    expect(parsed.event.uid).toBe("bk_abc123");
    if (parsed.event.kind !== "booked") return;

    expect(parsed.event.attendeeEmail).toBe("sam@acme.com");
    expect(parsed.event.ref).toBe("b~token~here.sig");
    expect(parsed.event.startAt.toISOString()).toBe("2026-08-06T13:00:00.000Z");
    expect(parsed.event.title).toBe("30 min intro between Akhil and Sam");
  });

  it("reads a reschedule and keeps the uid it replaces", () => {
    const parsed = parseCalcomWebhook({
      triggerEvent: "BOOKING_RESCHEDULED",
      payload: {
        uid: "bk_new",
        rescheduleUid: "bk_old",
        startTime: "2026-08-07T09:00:00.000Z",
        endTime: "2026-08-07T09:30:00.000Z",
        attendees: [{ email: "sam@acme.com" }],
      },
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok || parsed.event.kind !== "rescheduled") return;
    expect(parsed.event.previousUid).toBe("bk_old");
  });

  it("reads a cancellation with its reason", () => {
    const parsed = parseCalcomWebhook({
      triggerEvent: "BOOKING_CANCELLED",
      payload: {
        uid: "bk_abc123",
        startTime: "2026-08-06T13:00:00.000Z",
        endTime: "2026-08-06T13:30:00.000Z",
        cancellationReason: "Something came up",
      },
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok || parsed.event.kind !== "cancelled") return;
    expect(parsed.event.reason).toBe("Something came up");
  });

  it("treats a no-show flag as a no-show and a cleared one as ignorable", () => {
    const marked = parseCalcomWebhook({
      triggerEvent: "BOOKING_NO_SHOW_UPDATED",
      payload: {
        bookingUid: "bk_abc123",
        attendees: [{ email: "s@a.com", noShow: true }],
      },
    });
    expect(marked.ok && marked.event.kind).toBe("no_show");

    // Cal.com fires the same trigger to *un*-mark someone. Acting on that would
    // undo an operator's own correction.
    const cleared = parseCalcomWebhook({
      triggerEvent: "BOOKING_NO_SHOW_UPDATED",
      payload: {
        bookingUid: "bk_abc123",
        attendees: [{ email: "s@a.com", noShow: false }],
      },
    });
    expect(cleared.ok && cleared.event.kind).toBe("ignored");
  });

  it("ignores a trigger it does not act on rather than erroring", () => {
    // A 500 here would make Cal.com retry a form submission every few minutes
    // for as long as the webhook exists.
    const parsed = parseCalcomWebhook({
      triggerEvent: "FORM_SUBMITTED",
      payload: { uid: "whatever" },
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.event.kind).toBe("ignored");
    expect(parsed.event.trigger).toBe("FORM_SUBMITTED");
  });

  it("refuses a booking with an unreadable start time", () => {
    const parsed = parseCalcomWebhook({
      triggerEvent: "BOOKING_CREATED",
      payload: { uid: "bk", startTime: "soon", endTime: "later" },
    });
    expect(parsed.ok).toBe(false);
  });

  it("refuses something that is not a webhook envelope", () => {
    expect(parseCalcomWebhook({ hello: "world" }).ok).toBe(false);
    expect(parseCalcomWebhook("a string").ok).toBe(false);
  });

  it("survives unknown fields, which Cal.com adds without warning", () => {
    const parsed = parseCalcomWebhook({
      triggerEvent: "BOOKING_CREATED",
      somethingNew: true,
      payload: {
        uid: "bk_abc123",
        startTime: "2026-08-06T13:00:00.000Z",
        endTime: "2026-08-06T13:30:00.000Z",
        attendees: [],
        aBrandNewField: { nested: [1, 2, 3] },
      },
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok || parsed.event.kind !== "booked") return;
    expect(parsed.event.attendeeEmail).toBeNull();
  });
});
