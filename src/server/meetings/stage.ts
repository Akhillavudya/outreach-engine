import type { LeadStage } from "@/server/db/enums";

/**
 * What a booking's lifecycle does to a lead — `PLAN.md` §8 Phase 8: "Auto stage
 * transition to `meeting_scheduled`… No-show handling", and the Definition of
 * Done: "Cancellation reverts the lead stage and reopens follow-up."
 *
 * This is a **table, not a chain of ifs**, and it lives apart from the webhook
 * handler for the same reason `inbox/intents.ts` lives apart from the
 * classifier: it is the part of Phase 8 that can be proved. Whether Cal.com's
 * payload parsed is a question about someone else's API; what happens to a lead
 * once a booking is known is a total function over five events and a test can
 * walk all five.
 *
 * ## Forward only, with exactly one documented reversal
 *
 * `nextStage` in `inbox/intents.ts` refuses to pull a lead back from a stage
 * they earned, and the same rule holds here. A booking moves a lead to
 * `meeting_scheduled` only from a stage that precedes it — a `won` lead who
 * books a second call has not gone backwards to "meeting scheduled".
 *
 * Cancellation is the one reversal in the system, and it reverses exactly one
 * step: `meeting_scheduled` → `positive`. Not to `replied`, and not to
 * anything earlier. Someone who booked and then cancelled is still a person who
 * wanted to talk; the fact of the booking is evidence that survives its
 * cancellation. A lead at any other stage is left alone, which covers the case
 * where a reply already moved them on before the cancellation arrived.
 *
 * ## Cancellation does not restart the sequence
 *
 * "Reopens follow-up" in the DoD means the operator gets a task, not that the
 * cold sequence resumes. Dropping someone who just cancelled a call back into
 * an automated drip is the most tone-deaf thing this product could do, and
 * §3.3's stop-on-reply stopped those enrolments for a reason that has not
 * stopped being true. Nothing in this module touches `enrollments`. See
 * `docs/DECISIONS.md` D42.
 */

/** The lifecycle events this system acts on, after Cal.com's names are read. */
export type MeetingEvent =
  | "booked"
  | "rescheduled"
  | "cancelled"
  | "no_show"
  | "completed";

export interface MeetingPolicy {
  /** Where the meeting row lands. */
  status: "scheduled" | "rescheduled" | "cancelled" | "no_show" | "completed";
  /** The stage to move the lead *to*, or null to leave it alone. */
  stage: LeadStage | null;
  /** The task raised for the operator, or null. */
  task: { type: string; title: string } | null;
  /** Whether the Google Calendar event should exist after this. */
  keepsCalendarEvent: boolean;
}

export const MEETING_POLICY: Record<MeetingEvent, MeetingPolicy> = {
  booked: {
    status: "scheduled",
    stage: "meeting_scheduled",
    // No task: the meeting *is* the task, and it is on the operator's calendar.
    // `meeting.tick` raises the reminder nearer the time.
    task: null,
    keepsCalendarEvent: true,
  },
  rescheduled: {
    status: "rescheduled",
    // Already at `meeting_scheduled` from the original booking; a new time is
    // not a new stage.
    stage: "meeting_scheduled",
    task: null,
    keepsCalendarEvent: true,
  },
  cancelled: {
    status: "cancelled",
    stage: "positive",
    task: {
      type: "meeting_cancelled",
      title: "They cancelled — offer another time",
    },
    keepsCalendarEvent: false,
  },
  no_show: {
    status: "no_show",
    // Deliberately not `lost`. Someone who booked and did not turn up more
    // often forgot than decided, and writing them off on a missed call would
    // quietly delete a prospect — the same reasoning that keeps a low-confidence
    // classification off `lost` in `inbox/apply.ts`.
    stage: null,
    task: {
      type: "meeting_no_show",
      title: "They did not show — chase or close them out",
    },
    keepsCalendarEvent: true,
  },
  completed: {
    // Not `won`. A call happening is not a deal, and only the operator knows
    // which it was — which is exactly what the task asks them.
    status: "completed",
    stage: null,
    task: { type: "meeting_outcome", title: "How did the call go?" },
    keepsCalendarEvent: true,
  },
};

/**
 * Stages a booking may move a lead *out of*.
 *
 * Everything from `meeting_scheduled` onward is either the same rank or better,
 * and `unsubscribed` / `bounced` are terminal states a booking must not undo —
 * if someone unsubscribed and then somehow booked, the unsubscribe is the more
 * recent statement of what they want from us.
 */
const BOOKABLE_FROM = new Set<LeadStage>([
  "new",
  "researching",
  "ready",
  "contacted",
  "opened",
  "replied",
  "positive",
]);

/**
 * The stage to write when a booking is made, or `null` to leave it.
 *
 * @param current The lead's stage right now.
 */
export function stageOnBooking(current: string): LeadStage | null {
  if (current === "meeting_scheduled") return null;
  return BOOKABLE_FROM.has(current as LeadStage) ? "meeting_scheduled" : null;
}

/**
 * The stage to write when a booking is cancelled, or `null` to leave it.
 *
 * The single reversal in the system, and it is narrow on purpose: only a lead
 * still sitting at `meeting_scheduled` moves, and only one step back.
 */
export function stageOnCancellation(current: string): LeadStage | null {
  return current === "meeting_scheduled" ? "positive" : null;
}

/**
 * The stage a meeting event implies, given where the lead is now.
 *
 * One entry point so the webhook, the calendar sync and the operator's own
 * buttons cannot disagree about what a cancellation means.
 */
export function stageFor(event: MeetingEvent, current: string): LeadStage | null {
  switch (event) {
    case "booked":
    case "rescheduled":
      return stageOnBooking(current);
    case "cancelled":
      return stageOnCancellation(current);
    case "no_show":
    case "completed":
      return null;
  }
}
