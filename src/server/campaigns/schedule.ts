import type { SkipReason } from "@/server/db/enums";
import { nextWindowOpening, type SendingWindow } from "@/server/sending/window";
import { zonedParts, zonedTimeToInstant } from "@/server/sending/zone";

/**
 * Sequence timing policy — `PLAN.md` §8 Phase 6: "Follow-ups at configurable
 * intervals — default 3, 7, and 14 days."
 *
 * Everything here is a pure function of values the caller already holds. That
 * is deliberate: these are the arguable decisions of the whole phase — when the
 * next touch lands, and what happens to a step that could not be sent — and
 * they are worth being able to test without a database or a clock.
 *
 * **Delays are relative to the previous step**, not to enrolment (`DECISIONS.md`
 * D27). `nextRunAt = previousStep.sentAt + delay`, so defaults of 0/3/7/14 land
 * on days 0, 3, 10 and 24. Relative is the right default because the thing being
 * spaced is the *prospect's experience* of being contacted: three days after the
 * last email reads as a follow-up, three days after an email that itself slipped
 * a week reads as a pile-on.
 */

/** §8 Phase 6's stated defaults, in days, one per step. */
export const DEFAULT_STEP_DELAY_DAYS = [0, 3, 7, 14] as const;

/**
 * The most steps a campaign may have.
 *
 * A real cap rather than a guess: the two-phase reorder in `./steps.ts` moves
 * every step to `1000 + i` before writing final indexes, and a bounded sequence
 * is what guarantees the offset can never collide with a real index.
 */
export const MAX_SEQUENCE_STEPS = 12;

/**
 * How long the tick waits before looking at an enrollment again.
 *
 * `afterDispatch` is the important one: it is what resolves the race between a
 * 5-minute tick and the 45–240 second jitter §3.3 applies between sends. The
 * tick creates a message, then declines to reconsider that enrollment until the
 * send has had time to land, so it never sees its own in-flight work as a stall.
 */
export const RECHECK_MS = {
  /** Previous step is `scheduled`/`queued` — still in flight. */
  inFlight: 15 * 60_000,
  /** Previous step is `draft` — waiting on a person, who works in hours. */
  awaitingApproval: 60 * 60_000,
  /** This tick dispatched a step; come back once it has had time to send. */
  afterDispatch: 15 * 60_000,
  /** §3.3's kill switch is meant to be undone by hand, and soon. */
  killSwitch: 30 * 60_000,
  /** Matches `mailbox.healthcheck`'s hourly cron — sooner would be noise. */
  mailboxUnhealthy: 60 * 60_000,
} as const;

/**
 * How long a claimed enrollment stays invisible to other ticks.
 *
 * Double the tick interval: long enough that two ticks never process the same
 * row, short enough that a worker killed mid-tick frees it within one cycle.
 */
export const ENROLLMENT_LEASE_MS = 10 * 60_000;

/**
 * After this long with a previous step neither sent nor terminal, the
 * enrollment is paused for the operator instead of rechecked forever.
 *
 * A weekend-long outage should surface as one task on Monday, not as an
 * enrollment that has been quietly rechecking hourly since Friday.
 */
export const STALL_LIMIT_MS = 48 * 60 * 60_000;

export interface StepDelay {
  delayDays: number;
  delayHours: number;
}

/** When a step becomes due, given the instant its predecessor was sent. */
export function stepDueAt(anchor: Date, step: StepDelay): Date {
  const days = Number.isFinite(step.delayDays) ? Math.max(0, step.delayDays) : 0;
  const hours = Number.isFinite(step.delayHours) ? Math.max(0, step.delayHours) : 0;
  // Instant arithmetic on purpose. A 14-day delay across a DST transition lands
  // 14×24h later, and the window check then places it at the right *local*
  // hour — which is the behaviour wanted. Calendar arithmetic here would only
  // move the error somewhere less visible.
  return new Date(anchor.getTime() + days * 86_400_000 + hours * 3_600_000);
}

/**
 * The cumulative day offset of each step from enrolment.
 *
 * The sequence editor shows this above the step list, and it is the most
 * valuable pixel on that page: an operator who types "3, 7, 14" is thinking in
 * absolute days, and D27 makes those delays relative. Showing "day 0 · day 3 ·
 * day 10 · day 24" is what stops them discovering the difference from a
 * prospect.
 *
 * Fractional when a step uses hours — the formatter, not this, decides how to
 * say that.
 */
export function cumulativeSchedule(steps: readonly StepDelay[]): number[] {
  let total = 0;
  return steps.map((step) => {
    total += Math.max(0, step.delayDays) + Math.max(0, step.delayHours) / 24;
    return total;
  });
}

/** "day 3", or "day 3 + 6h" when a step is measured in hours. */
export function describeDayOffset(days: number): string {
  const whole = Math.floor(days + 1e-9);
  const hours = Math.round((days - whole) * 24);
  return hours > 0 ? `day ${whole} + ${hours}h` : `day ${whole}`;
}

/* -------------------------------------------------------------------------
 * What to do with a step that was skipped
 * ---------------------------------------------------------------------- */

/**
 * `revive` puts the *same* message row back to `scheduled` rather than
 * advancing to the next step: the step has not happened yet, and minting a
 * fresh row per attempt would leave one skipped message per retry in the
 * lead's timeline for something the prospect never experienced.
 */
export type RetryPlan =
  | { kind: "proceed" }
  | { kind: "stop"; summary: string }
  | { kind: "pause"; summary: string }
  | { kind: "revive"; at: Date; summary: string };

export interface RetryContext {
  now: Date;
  /**
   * The window in force for this lead, or `null` when no usable mailbox window
   * could be resolved. Null degrades every window-shaped retry to a plain
   * interval — a sequence must not stall because a mailbox was misconfigured.
   */
  window: SendingWindow | null;
}

/**
 * What the tick should do when the previous step was skipped.
 *
 * The distinction that matters is between reasons that are *about this lead*
 * and reasons that are *about this moment*. A suppressed address will still be
 * suppressed tomorrow, so retrying it mints one skipped message per step
 * forever; a daily cap resets at midnight, so the same step simply has not had
 * its turn yet.
 */
export function retryPlanFor(reason: SkipReason, ctx: RetryContext): RetryPlan {
  switch (reason) {
    // Terminal for this lead. Every one of these is a fact about the person,
    // not about the clock, and no later step will find it changed.
    case "do_not_contact":
      return { kind: "stop", summary: "Lead is marked do-not-contact." };
    case "suppressed":
      return { kind: "stop", summary: "Address is on the suppression list." };
    case "no_email":
      return { kind: "stop", summary: "Lead has no email address." };
    case "replied":
      return { kind: "stop", summary: "The lead replied." };
    case "bounced":
      return { kind: "stop", summary: "The address bounced." };

    // The operator read this step and chose to pass on it. The step still
    // counts as having happened, so the next one is anchored on it and the
    // sequence carries on.
    case "operator_skipped":
      return { kind: "proceed" };

    case "outside_window": {
      const at = ctx.window ? nextWindowOpening(ctx.window, ctx.now) : null;
      return at
        ? { kind: "revive", at, summary: "Outside the sending window." }
        : {
            kind: "pause",
            summary:
              "The sending window can never open — no sending days, or an end before the start. Fix the schedule to resume.",
          };
    }

    case "daily_cap":
    case "warmup_cap": {
      // The cap resets on the mailbox's calendar day, so the earliest this step
      // can go is the next window opening on or after local midnight.
      const at = ctx.window ? nextMidnightOpening(ctx.window, ctx.now) : null;
      return {
        kind: "revive",
        at: at ?? new Date(ctx.now.getTime() + 24 * 3_600_000),
        summary:
          reason === "warmup_cap"
            ? "Warm-up limit reached for today."
            : "Daily cap reached for today.",
      };
    }

    case "mailbox_unhealthy":
      return {
        kind: "revive",
        at: new Date(ctx.now.getTime() + RECHECK_MS.mailboxUnhealthy),
        summary: "The mailbox is not healthy.",
      };

    case "kill_switch":
      return {
        kind: "revive",
        at: new Date(ctx.now.getTime() + RECHECK_MS.killSwitch),
        summary: "Sending is paused for this workspace.",
      };

    // §6's gate. `message.render` forces low-confidence generations onto the
    // approval path, so this should not reach the tick at all — but if a
    // message was skipped this way, only a person adding context can unblock
    // it, and rechecking would never change the answer.
    case "low_confidence":
      return {
        kind: "pause",
        summary: "The AI could not personalise this step. Add context to resume.",
      };
  }
}

/**
 * The first window opening at or after the next local midnight.
 *
 * Midnight is the boundary `dailySendCounters.date` uses, so this is the
 * earliest instant the cap can have reset. `nextWindowOpening` then moves it
 * forward to whenever the operator actually sends — typically the morning.
 */
export function nextMidnightOpening(window: SendingWindow, now: Date): Date | null {
  const today = zonedParts(now, window.timezone);
  // Day + 1 overflows the month correctly through `Date.UTC` inside
  // `zonedTimeToInstant`, so no calendar handling is needed here.
  const midnight = zonedTimeToInstant(window.timezone, {
    year: today.year,
    month: today.month,
    day: today.day + 1,
    minutes: 0,
  });

  return nextWindowOpening(window, midnight);
}
