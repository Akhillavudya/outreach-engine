import { describe, expect, it } from "vitest";

import { warmupDaysRemaining, warmupState } from "./warmup";

const KOLKATA = "Asia/Kolkata";

/** Day 1 begins at this instant — 09:00 local on 2026-08-03. */
const START = new Date("2026-08-03T03:30:00Z");

function stateOn(dayOffset: number, dailyCap = 50, hoursIntoDay = 4) {
  const at = new Date(
    START.getTime() + dayOffset * 86_400_000 + hoursIntoDay * 3_600_000,
  );
  return warmupState({ warmupStartedAt: START, dailyCap, timezone: KOLKATA }, at);
}

describe("warmupState", () => {
  it("allows 10 sends on day one", () => {
    // §3.3: "day 1 = 10 sends".
    expect(stateOn(0)).toMatchObject({ limit: 10, day: 1, complete: false });
  });

  it("adds five a day", () => {
    // §3.3: "+5/day".
    expect(stateOn(1).limit).toBe(15);
    expect(stateOn(2).limit).toBe(20);
    expect(stateOn(5).limit).toBe(35);
  });

  it("never exceeds the configured cap", () => {
    // §3.3: "until the configured cap".
    expect(stateOn(8, 50).limit).toBe(50);
    expect(stateOn(80, 50).limit).toBe(50);
    expect(stateOn(3, 12).limit).toBe(12);
  });

  it("reports completion once the ramp reaches the cap", () => {
    expect(stateOn(7, 50).complete).toBe(false);
    expect(stateOn(8, 50)).toMatchObject({ limit: 50, complete: true });
  });

  it("advances at local midnight, not 24 hours after connecting", () => {
    // Connected at 09:00 local on the 3rd; 01:00 local on the 4th is day 2,
    // even though only 16 hours have passed.
    const nextLocalMorning = new Date("2026-08-03T19:30:00Z"); // 01:00 IST on the 4th
    expect(
      warmupState(
        { warmupStartedAt: START, dailyCap: 50, timezone: KOLKATA },
        nextLocalMorning,
      ),
    ).toMatchObject({ day: 2, limit: 15 });
  });

  it("treats a null start as an established mailbox", () => {
    // The only way this is null is that someone cleared it deliberately, which
    // is how the operator says "this mailbox has sent normal mail for years".
    expect(
      warmupState({ warmupStartedAt: null, dailyCap: 50, timezone: KOLKATA }, START),
    ).toEqual({ limit: 50, day: null, complete: true });
  });

  it("stays on day one if the clock reads earlier than the start", () => {
    const before = new Date(START.getTime() - 86_400_000);
    expect(
      warmupState({ warmupStartedAt: START, dailyCap: 50, timezone: KOLKATA }, before),
    ).toMatchObject({ day: 1, limit: 10 });
  });

  it("cannot be raised by lowering the cap and raising it again", () => {
    // The ramp is a function of the start timestamp alone — §3.3's "so it
    // cannot be bypassed by editing one field".
    expect(stateOn(1, 5).limit).toBe(5);
    expect(stateOn(1, 50).limit).toBe(15);
  });

  it("handles a zero or negative cap without granting sends", () => {
    expect(stateOn(4, 0).limit).toBe(0);
    expect(stateOn(4, -10).limit).toBe(0);
  });
});

describe("warmupDaysRemaining", () => {
  it("counts down to the day the cap is reached", () => {
    const input = { warmupStartedAt: START, dailyCap: 50, timezone: KOLKATA };
    // 10, 15, 20, 25, 30, 35, 40, 45, 50 — nine days.
    expect(warmupDaysRemaining(input, START)).toBe(8);
    expect(warmupDaysRemaining(input, new Date(START.getTime() + 7 * 86_400_000))).toBe(
      1,
    );
  });

  it("is zero once the ramp is complete", () => {
    const input = { warmupStartedAt: START, dailyCap: 50, timezone: KOLKATA };
    expect(warmupDaysRemaining(input, new Date(START.getTime() + 30 * 86_400_000))).toBe(
      0,
    );
  });

  it("is zero for a mailbox that is not warming up", () => {
    expect(
      warmupDaysRemaining(
        { warmupStartedAt: null, dailyCap: 50, timezone: KOLKATA },
        START,
      ),
    ).toBe(0);
  });
});
