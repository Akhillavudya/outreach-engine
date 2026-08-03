import { describe, expect, it } from "vitest";

import {
  isWindowUsable,
  isWithinWindow,
  nextWindowOpening,
  resolveTimezone,
  type SendingWindow,
} from "./window";

const KOLKATA = "Asia/Kolkata";

/** Weekdays, 09:00–17:00 IST. */
const window: SendingWindow = {
  timezone: KOLKATA,
  sendingDays: [1, 2, 3, 4, 5],
  windowStart: 9 * 60,
  windowEnd: 17 * 60,
};

/** 2026-08-03 is a Monday. */
const mondayMorning = new Date("2026-08-03T04:00:00Z"); // 09:30 IST

describe("resolveTimezone", () => {
  it("prefers the lead's zone", () => {
    // §3.3: "in the *lead's* timezone where known, falling back to the mailbox".
    expect(resolveTimezone("America/New_York", KOLKATA)).toBe("America/New_York");
  });

  it("falls back to the mailbox for a missing or blank lead zone", () => {
    expect(resolveTimezone(null, KOLKATA)).toBe(KOLKATA);
    expect(resolveTimezone(undefined, KOLKATA)).toBe(KOLKATA);
    expect(resolveTimezone("   ", KOLKATA)).toBe(KOLKATA);
  });
});

describe("isWindowUsable", () => {
  it("accepts a normal business-hours window", () => {
    expect(isWindowUsable(window)).toBe(true);
  });

  it("rejects a window with no sending days", () => {
    expect(isWindowUsable({ ...window, sendingDays: [] })).toBe(false);
  });

  it("rejects an end at or before the start", () => {
    expect(isWindowUsable({ ...window, windowEnd: window.windowStart })).toBe(false);
    expect(isWindowUsable({ ...window, windowStart: 1_020, windowEnd: 540 })).toBe(false);
  });

  it("rejects times outside a day", () => {
    expect(isWindowUsable({ ...window, windowStart: -1 })).toBe(false);
    expect(isWindowUsable({ ...window, windowEnd: 1_500 })).toBe(false);
  });
});

describe("isWithinWindow", () => {
  it("is open inside business hours on a sending day", () => {
    expect(isWithinWindow(window, mondayMorning)).toBe(true);
  });

  it("is closed before the window opens", () => {
    // 08:59 IST.
    expect(isWithinWindow(window, new Date("2026-08-03T03:29:00Z"))).toBe(false);
  });

  it("is closed at the closing minute, not one minute later", () => {
    // The end is exclusive: 17:00 is closed, 16:59 is open.
    expect(isWithinWindow(window, new Date("2026-08-03T11:29:00Z"))).toBe(true);
    expect(isWithinWindow(window, new Date("2026-08-03T11:30:00Z"))).toBe(false);
  });

  it("is closed at the weekend", () => {
    // 2026-08-08 is a Saturday.
    expect(isWithinWindow(window, new Date("2026-08-08T05:00:00Z"))).toBe(false);
  });

  it("evaluates the hour in the window's zone, not UTC", () => {
    // 04:00 UTC is inside 09:00–17:00 IST but outside it in UTC.
    expect(isWithinWindow(window, mondayMorning)).toBe(true);
    expect(isWithinWindow({ ...window, timezone: "UTC" }, mondayMorning)).toBe(false);
  });

  it("fails closed on a malformed window", () => {
    // A silent 3am send is only visible to the recipient; a skipped message is
    // visible to the operator.
    expect(isWithinWindow({ ...window, sendingDays: [] }, mondayMorning)).toBe(false);
    expect(isWithinWindow({ ...window, windowStart: 1_020, windowEnd: 540 }, mondayMorning)).toBe(
      false,
    );
  });
});

describe("nextWindowOpening", () => {
  it("returns now when the window is already open", () => {
    expect(nextWindowOpening(window, mondayMorning)).toEqual(mondayMorning);
  });

  it("returns this morning's opening when called before it", () => {
    const opening = nextWindowOpening(window, new Date("2026-08-03T02:00:00Z"));
    expect(opening?.toISOString()).toBe("2026-08-03T03:30:00.000Z"); // 09:00 IST
  });

  it("rolls to the next day once the window has closed", () => {
    const opening = nextWindowOpening(window, new Date("2026-08-03T13:00:00Z")); // 18:30 IST
    expect(opening?.toISOString()).toBe("2026-08-04T03:30:00.000Z");
  });

  it("skips the weekend", () => {
    // Friday 2026-08-07, after hours.
    const opening = nextWindowOpening(window, new Date("2026-08-07T13:00:00Z"));
    expect(opening?.toISOString()).toBe("2026-08-10T03:30:00.000Z"); // Monday
  });

  it("honours a single-day schedule", () => {
    const wednesdays = { ...window, sendingDays: [3] };
    const opening = nextWindowOpening(wednesdays, new Date("2026-08-03T04:00:00Z"));
    expect(opening?.toISOString()).toBe("2026-08-05T03:30:00.000Z");
  });

  it("returns null when the window can never open", () => {
    // The caller must skip rather than schedule a job that would never run.
    expect(nextWindowOpening({ ...window, sendingDays: [] }, mondayMorning)).toBeNull();
    expect(
      nextWindowOpening({ ...window, windowStart: 600, windowEnd: 600 }, mondayMorning),
    ).toBeNull();
  });

  it("always returns an instant that is itself inside the window", () => {
    const zones = [KOLKATA, "America/New_York", "UTC", "Australia/Adelaide"];
    for (const timezone of zones) {
      for (let hour = 0; hour < 24 * 9; hour += 7) {
        const now = new Date(Date.UTC(2026, 9, 25, hour));
        const opening = nextWindowOpening({ ...window, timezone }, now);
        expect(opening).not.toBeNull();
        expect(isWithinWindow({ ...window, timezone }, opening as Date)).toBe(true);
        expect((opening as Date).getTime()).toBeGreaterThanOrEqual(now.getTime());
      }
    }
  });
});
