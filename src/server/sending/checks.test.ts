import { describe, expect, it } from "vitest";

import { effectiveWindow, evaluateSendChecks, type SendCheckInput } from "./checks";
import { JITTER_MAX_MS, JITTER_MIN_MS, jitterMs, nextSendAt } from "./jitter";

/** Monday 09:30 IST. */
const NOW = new Date("2026-08-03T04:00:00Z");

const base: SendCheckInput = {
  workspace: { sendingPaused: false },
  mailbox: {
    status: "healthy",
    timezone: "Asia/Kolkata",
    sendingDays: [1, 2, 3, 4, 5],
    windowStart: 9 * 60,
    windowEnd: 17 * 60,
  },
  lead: { email: "lead@acme.test", doNotContact: false, timezone: null },
  suppressed: false,
  autoSend: null,
  campaignWindow: null,
  now: NOW,
};

const check = (overrides: Partial<SendCheckInput> = {}) =>
  evaluateSendChecks({ ...base, ...overrides });

describe("evaluateSendChecks", () => {
  it("allows a clean send", () => {
    expect(check()).toEqual({ allowed: true });
  });

  it("stops on the kill switch first", () => {
    // §3.3's global pause. Checked before anything else, so pausing is always
    // the reason shown even when the lead is also suppressed.
    const decision = check({
      workspace: { sendingPaused: true },
      lead: { ...base.lead, doNotContact: true },
      suppressed: true,
    });

    expect(decision).toMatchObject({ allowed: false, reason: "kill_switch" });
  });

  it("stops on doNotContact before suppression", () => {
    // §5 fixes this order.
    expect(
      check({ lead: { ...base.lead, doNotContact: true }, suppressed: true }),
    ).toMatchObject({ reason: "do_not_contact" });
  });

  it("stops on a missing address", () => {
    expect(check({ lead: { ...base.lead, email: null } })).toMatchObject({
      reason: "no_email",
    });
    expect(check({ lead: { ...base.lead, email: "   " } })).toMatchObject({
      reason: "no_email",
    });
  });

  it("stops on suppression", () => {
    // §3.2: checked immediately before the API call, never at enrolment.
    const decision = check({ suppressed: true });
    expect(decision).toMatchObject({ allowed: false, reason: "suppressed" });
    expect(decision).toHaveProperty(
      "message",
      expect.stringContaining("suppression list"),
    );
  });

  it("stops when there is no mailbox at all", () => {
    expect(check({ mailbox: null })).toMatchObject({ reason: "mailbox_unhealthy" });
  });

  it("names a disconnected mailbox with the action that fixes it", () => {
    // §7: errors say what happened and what to do.
    const decision = check({
      mailbox: { ...base.mailbox!, status: "disconnected" },
    });
    expect(decision).toMatchObject({ reason: "mailbox_unhealthy" });
    expect(decision).toHaveProperty("message", expect.stringContaining("reconnect"));
  });

  it("refuses to send from a degraded mailbox", () => {
    expect(check({ mailbox: { ...base.mailbox!, status: "degraded" } })).toMatchObject({
      reason: "mailbox_unhealthy",
    });
  });

  it("blocks a low-confidence generation from auto-sending", () => {
    // Phase 4's DoD is only true because the send path obeys this.
    const decision = check({
      autoSend: { allowed: false, reason: "Confidence is low — nothing specific." },
    });

    expect(decision).toMatchObject({ allowed: false, reason: "low_confidence" });
    expect(decision).toHaveProperty("message", "Confidence is low — nothing specific.");
  });

  it("allows a high-confidence generation", () => {
    expect(check({ autoSend: { allowed: true, reason: "" } })).toEqual({ allowed: true });
  });

  it("stops outside the sending window", () => {
    // 22:00 IST on the same Monday.
    expect(check({ now: new Date("2026-08-03T16:30:00Z") })).toMatchObject({
      reason: "outside_window",
    });
  });

  it("evaluates the window in the lead's zone when it is known", () => {
    // §3.3. 04:00 UTC is 09:30 in Kolkata but 00:00 in New York.
    const decision = check({
      lead: { ...base.lead, timezone: "America/New_York" },
    });

    expect(decision).toMatchObject({ reason: "outside_window" });
    expect(decision).toHaveProperty(
      "message",
      expect.stringContaining("America/New_York"),
    );
  });

  it("lets a campaign window override the mailbox schedule", () => {
    // §4: null inherits the mailbox's schedule.
    expect(
      check({
        campaignWindow: { sendingDays: [1], windowStart: 10 * 60, windowEnd: 11 * 60 },
      }),
    ).toMatchObject({ reason: "outside_window" });

    expect(
      check({
        campaignWindow: { sendingDays: null, windowStart: null, windowEnd: null },
      }),
    ).toEqual({ allowed: true });
  });
});

describe("effectiveWindow", () => {
  it("layers the campaign over the mailbox, field by field", () => {
    const resolved = effectiveWindow({
      ...base,
      campaignWindow: { sendingDays: [1, 2], windowStart: null, windowEnd: 18 * 60 },
    });

    expect(resolved).toEqual({
      timezone: "Asia/Kolkata",
      sendingDays: [1, 2],
      windowStart: 9 * 60,
      windowEnd: 18 * 60,
    });
  });

  it("is null without a mailbox", () => {
    expect(effectiveWindow({ ...base, mailbox: null })).toBeNull();
  });
});

describe("jitter", () => {
  it("stays inside the 45–240 second range §3.3 specifies", () => {
    for (let i = 0; i < 500; i += 1) {
      const delay = jitterMs();
      expect(delay).toBeGreaterThanOrEqual(JITTER_MIN_MS);
      expect(delay).toBeLessThanOrEqual(JITTER_MAX_MS);
    }
  });

  it("reaches both ends of the range", () => {
    expect(jitterMs(() => 0)).toBe(JITTER_MIN_MS);
    expect(jitterMs(() => 0.999999)).toBe(JITTER_MAX_MS);
  });

  it("is never a fixed interval", () => {
    // §3.3 states this as the rule, not as a preference.
    const delays = new Set(Array.from({ length: 200 }, () => jitterMs()));
    expect(delays.size).toBeGreaterThan(100);
  });

  it("offsets from the previous send", () => {
    const previous = new Date("2026-08-03T04:00:00Z");
    expect(nextSendAt(previous, () => 0).toISOString()).toBe("2026-08-03T04:00:45.000Z");
  });
});
