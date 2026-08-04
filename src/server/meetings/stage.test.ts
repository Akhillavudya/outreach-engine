import { describe, expect, it } from "vitest";

import type { LeadStage } from "@/server/db/enums";

import {
  MEETING_POLICY,
  stageFor,
  stageOnBooking,
  stageOnCancellation,
  type MeetingEvent,
} from "./stage";

/**
 * `PLAN.md` §8 Phase 8's Definition of Done is one sentence about stages —
 * "Cancellation reverts the lead stage and reopens follow-up" — and this file
 * is what makes it a fact rather than an intention.
 *
 * The table in `stage.ts` is total over five events and thirteen stages, so
 * these walk all of it rather than sampling.
 */

const ALL_STAGES: LeadStage[] = [
  "new",
  "researching",
  "ready",
  "contacted",
  "opened",
  "replied",
  "positive",
  "meeting_scheduled",
  "won",
  "lost",
  "unsubscribed",
  "bounced",
];

const ALL_EVENTS: MeetingEvent[] = [
  "booked",
  "rescheduled",
  "cancelled",
  "no_show",
  "completed",
];

describe("stageOnBooking", () => {
  it("moves every pre-meeting stage to meeting_scheduled", () => {
    for (const stage of [
      "new",
      "researching",
      "ready",
      "contacted",
      "opened",
      "replied",
      "positive",
    ] as LeadStage[]) {
      expect(stageOnBooking(stage)).toBe("meeting_scheduled");
    }
  });

  it("leaves a lead who is already there alone", () => {
    expect(stageOnBooking("meeting_scheduled")).toBeNull();
  });

  it("never pulls a lead back from a stage they earned", () => {
    // A won customer booking a second call has not regressed to "meeting
    // scheduled", and an unsubscribe is a more recent statement of what they
    // want from us than a booking is.
    for (const stage of ["won", "lost", "unsubscribed", "bounced"] as LeadStage[]) {
      expect(stageOnBooking(stage)).toBeNull();
    }
  });
});

describe("stageOnCancellation", () => {
  it("reverts exactly one step, and only from meeting_scheduled", () => {
    expect(stageOnCancellation("meeting_scheduled")).toBe("positive");
  });

  it("leaves every other stage untouched", () => {
    for (const stage of ALL_STAGES) {
      if (stage === "meeting_scheduled") continue;
      expect(stageOnCancellation(stage)).toBeNull();
    }
  });

  it("does not pull a won lead back", () => {
    // The case that matters: a deal closed after the call, then the calendar
    // entry was tidied up. Reverting that would delete a customer.
    expect(stageOnCancellation("won")).toBeNull();
  });
});

describe("stageFor", () => {
  it("never returns a stage for a no-show or a completed call", () => {
    // Neither is evidence of anything the operator has not already told us.
    // Writing a lead off for missing a call would quietly delete a prospect.
    for (const stage of ALL_STAGES) {
      expect(stageFor("no_show", stage)).toBeNull();
      expect(stageFor("completed", stage)).toBeNull();
    }
  });

  it("agrees with the single-purpose helpers for every stage", () => {
    for (const stage of ALL_STAGES) {
      expect(stageFor("booked", stage)).toBe(stageOnBooking(stage));
      expect(stageFor("rescheduled", stage)).toBe(stageOnBooking(stage));
      expect(stageFor("cancelled", stage)).toBe(stageOnCancellation(stage));
    }
  });

  it("is total: every event and stage answers without throwing", () => {
    for (const event of ALL_EVENTS) {
      for (const stage of ALL_STAGES) {
        expect(() => stageFor(event, stage)).not.toThrow();
      }
    }
  });
});

describe("MEETING_POLICY", () => {
  it("only cancellation removes the calendar event", () => {
    for (const event of ALL_EVENTS) {
      expect(MEETING_POLICY[event].keepsCalendarEvent).toBe(event !== "cancelled");
    }
  });

  it("raises a task for exactly the events that need a human decision", () => {
    // A booking needs no task — it is already on the calendar, and
    // `meeting.tick` raises the reminder nearer the time.
    expect(MEETING_POLICY.booked.task).toBeNull();
    expect(MEETING_POLICY.rescheduled.task).toBeNull();

    expect(MEETING_POLICY.cancelled.task?.type).toBe("meeting_cancelled");
    expect(MEETING_POLICY.no_show.task?.type).toBe("meeting_no_show");
    expect(MEETING_POLICY.completed.task?.type).toBe("meeting_outcome");
  });

  it("never marks a completed call as won", () => {
    // A call happening is not a deal. Only the operator knows which it was,
    // which is exactly what the outcome task asks them.
    expect(MEETING_POLICY.completed.stage).toBeNull();
  });
});
