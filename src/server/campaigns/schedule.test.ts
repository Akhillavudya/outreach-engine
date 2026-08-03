import { describe, expect, it } from "vitest";

import type { SkipReason } from "@/server/db/enums";
import type { SendingWindow } from "@/server/sending/window";

import {
  cumulativeSchedule,
  DEFAULT_STEP_DELAY_DAYS,
  describeDayOffset,
  nextMidnightOpening,
  retryPlanFor,
  stepDueAt,
} from "./schedule";

const KOLKATA = "Asia/Kolkata";

/** Weekdays, 09:00–17:00 IST. */
const window: SendingWindow = {
  timezone: KOLKATA,
  sendingDays: [1, 2, 3, 4, 5],
  windowStart: 9 * 60,
  windowEnd: 17 * 60,
};

/** 2026-08-03 is a Monday. 10:00 IST. */
const mondayMorning = new Date("2026-08-03T04:30:00Z");

const defaultSteps = DEFAULT_STEP_DELAY_DAYS.map((delayDays) => ({
  delayDays,
  delayHours: 0,
}));

describe("stepDueAt", () => {
  it("adds the delay to the previous step's send", () => {
    // D27: `nextRunAt = previousStep.sentAt + delay`.
    expect(stepDueAt(mondayMorning, { delayDays: 3, delayHours: 0 })).toEqual(
      new Date("2026-08-06T04:30:00Z"),
    );
  });

  it("adds days and hours together", () => {
    expect(stepDueAt(mondayMorning, { delayDays: 1, delayHours: 6 })).toEqual(
      new Date("2026-08-04T10:30:00Z"),
    );
  });

  it("treats a zero delay as immediately due", () => {
    expect(stepDueAt(mondayMorning, { delayDays: 0, delayHours: 0 })).toEqual(
      mondayMorning,
    );
  });

  it("refuses to move a step backwards", () => {
    expect(stepDueAt(mondayMorning, { delayDays: -5, delayHours: -2 })).toEqual(
      mondayMorning,
    );
  });

  it("uses instant arithmetic across a DST transition", () => {
    // 2026-03-08 is the US spring-forward. 14 days later is 14×24h later, and
    // the window check is what places the send at a sensible local hour.
    const before = new Date("2026-03-01T14:00:00Z");
    expect(stepDueAt(before, { delayDays: 14, delayHours: 0 })).toEqual(
      new Date("2026-03-15T14:00:00Z"),
    );
  });
});

describe("cumulativeSchedule", () => {
  it("turns the 0/3/7/14 defaults into days 0, 3, 10 and 24", () => {
    // The number every operator gets wrong: delays are relative, so "3, 7, 14"
    // is not days 3, 7 and 14. This is the assertion the sequence editor's
    // schedule strip exists to make visible.
    expect(cumulativeSchedule(defaultSteps)).toEqual([0, 3, 10, 24]);
  });

  it("is empty for a campaign with no steps", () => {
    expect(cumulativeSchedule([])).toEqual([]);
  });

  it("counts hours as a fraction of a day", () => {
    expect(
      cumulativeSchedule([
        { delayDays: 0, delayHours: 0 },
        { delayDays: 1, delayHours: 12 },
      ]),
    ).toEqual([0, 1.5]);
  });
});

describe("describeDayOffset", () => {
  it("names a whole day", () => {
    expect(describeDayOffset(10)).toBe("day 10");
  });

  it("names the leftover hours", () => {
    expect(describeDayOffset(1.5)).toBe("day 1 + 12h");
  });
});

describe("retryPlanFor", () => {
  const ctx = { now: mondayMorning, window };

  it.each<SkipReason>(["do_not_contact", "suppressed", "no_email", "replied", "bounced"])(
    "stops the enrollment for %s",
    (reason) => {
      // Facts about the person, not about the clock. Retrying these mints one
      // skipped message per step, forever.
      expect(retryPlanFor(reason, ctx).kind).toBe("stop");
    },
  );

  it("proceeds past a step the operator skipped", () => {
    expect(retryPlanFor("operator_skipped", ctx)).toEqual({ kind: "proceed" });
  });

  it("revives an out-of-window step at the next opening", () => {
    // Friday 18:00 IST — after the window closed.
    const fridayEvening = new Date("2026-08-07T12:30:00Z");
    const plan = retryPlanFor("outside_window", { now: fridayEvening, window });

    expect(plan.kind).toBe("revive");
    // Monday 09:00 IST, not Saturday.
    if (plan.kind === "revive") {
      expect(plan.at).toEqual(new Date("2026-08-10T03:30:00Z"));
    }
  });

  it("pauses when the window can never open", () => {
    const plan = retryPlanFor("outside_window", {
      now: mondayMorning,
      window: { ...window, sendingDays: [] },
    });
    expect(plan.kind).toBe("pause");
  });

  it.each<SkipReason>(["daily_cap", "warmup_cap"])(
    "revives %s at the next day's opening, not immediately",
    (reason) => {
      const plan = retryPlanFor(reason, ctx);
      expect(plan.kind).toBe("revive");
      // Tuesday 09:00 IST. The counter resets on the mailbox's calendar day.
      if (plan.kind === "revive") {
        expect(plan.at).toEqual(new Date("2026-08-04T03:30:00Z"));
      }
    },
  );

  it("falls back to a day later when there is no usable window", () => {
    const plan = retryPlanFor("daily_cap", { now: mondayMorning, window: null });
    expect(plan.kind).toBe("revive");
    if (plan.kind === "revive") {
      expect(plan.at).toEqual(new Date("2026-08-04T04:30:00Z"));
    }
  });

  it("rechecks an unhealthy mailbox on the healthcheck's period", () => {
    const plan = retryPlanFor("mailbox_unhealthy", ctx);
    expect(plan.kind).toBe("revive");
    if (plan.kind === "revive") {
      expect(plan.at.getTime() - mondayMorning.getTime()).toBe(60 * 60_000);
    }
  });

  it("rechecks the kill switch every half hour", () => {
    const plan = retryPlanFor("kill_switch", ctx);
    expect(plan.kind).toBe("revive");
    if (plan.kind === "revive") {
      expect(plan.at.getTime() - mondayMorning.getTime()).toBe(30 * 60_000);
    }
  });

  it("pauses a low-confidence step for a person", () => {
    // §6's gate: only added context changes the answer, so rechecking is futile.
    expect(retryPlanFor("low_confidence", ctx).kind).toBe("pause");
  });
});

describe("nextMidnightOpening", () => {
  it("skips the weekend", () => {
    // Friday 10:00 IST — the next local midnight is Saturday, which is not a
    // sending day, so the answer is Monday morning.
    const friday = new Date("2026-08-07T04:30:00Z");
    expect(nextMidnightOpening(window, friday)).toEqual(new Date("2026-08-10T03:30:00Z"));
  });

  it("rolls over a month boundary", () => {
    // Friday 2026-07-31, 10:00 IST.
    const monthEnd = new Date("2026-07-31T04:30:00Z");
    expect(nextMidnightOpening(window, monthEnd)).toEqual(
      new Date("2026-08-03T03:30:00Z"),
    );
  });
});
