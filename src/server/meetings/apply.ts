import { and, eq } from "drizzle-orm";

import type { CalcomEvent } from "@/server/clients/calcom";
import { verifyLinkToken } from "@/server/crypto/links";
import type { ScopedDb } from "@/server/db/scoped";
import type { TenantRow } from "@/server/db/tenancy";
import { isUniqueViolation } from "@/server/leads/repository";

import { MEETING_POLICY, stageFor, type MeetingEvent } from "./stage";

/**
 * Turning a Cal.com webhook into state — `PLAN.md` §5 `webhook.calcom`:
 * "Booking created/rescheduled/cancelled → upsert `meetings` → move lead stage
 * → sync to Google Calendar."
 *
 * The analogue of `inbox/apply.ts`, and written the same way and for the same
 * reason: **one function, several callers.** The webhook path, the calendar
 * sync that notices a change made in Google, and the operator's own buttons on
 * `/meetings` all end here, so a meeting cancelled in Cal.com and one cancelled
 * by hand cannot behave differently.
 *
 * Free of Next.js and pg-boss imports, so the worker and the integration test
 * both call it directly.
 */

export type Meeting = TenantRow<"meetings">;

export type ApplyOutcome =
  | {
      kind: "applied";
      meeting: Meeting;
      event: MeetingEvent;
      stage: string | null;
      taskCreated: boolean;
    }
  /** No lead in this workspace owns this booking — see {@link resolveLead}. */
  | { kind: "unmatched"; reason: "no_ref" | "ref_foreign" | "email_unknown" }
  /** A trigger this system records but does not act on. */
  | { kind: "ignored"; trigger: string }
  /** A cancellation or no-show for a booking we never saw created. */
  | { kind: "unknown_booking"; uid: string };

export interface ApplyInput {
  event: CalcomEvent;
  now?: Date;
}

/**
 * Resolves the booking to a lead in *this* workspace.
 *
 * Two strategies, in confidence order, mirroring `inbox/match.ts`:
 *
 * 1. **The signed ref** the booking link carried. Exact, and immune to the
 *    prospect booking from a different address than the one we mailed.
 * 2. **The attendee's email**, for a link the operator pasted by hand.
 *
 * Refusing is a real outcome, not a failure. A booking from someone who is not
 * a lead is the operator's dentist appointment on the same Cal.com account, and
 * inventing a lead from it would put a stranger's name in the prospect database
 * — the same boundary `DECISIONS.md` D33 draws for inbound mail.
 */
async function resolveLead(
  data: ScopedDb,
  event: CalcomEvent,
): Promise<{ leadId: string } | { failure: "no_ref" | "ref_foreign" | "email_unknown" }> {
  const ref = "ref" in event ? event.ref : null;

  if (ref) {
    const verified = verifyLinkToken("booking", ref);
    if (verified.ok) {
      // The token names its own workspace, and it must be *this* one. A valid
      // token minted for another tenant is the one way a cross-workspace write
      // could be attempted here, and this is where it stops.
      if (verified.claims.workspaceId !== data.workspaceId) {
        return { failure: "ref_foreign" };
      }
      const lead = await data.leads.findById(verified.claims.leadId);
      if (lead) return { leadId: lead.id };
    }
    // A ref that does not verify falls through to the email match rather than
    // failing: a mail client that mangled the URL should not cost a booking.
  }

  const email = "attendeeEmail" in event ? event.attendeeEmail : null;
  if (!email) return { failure: ref ? "email_unknown" : "no_ref" };

  const lead = await data.leads.findFirst({ where: (t) => eq(t.email, email) });
  return lead ? { leadId: lead.id } : { failure: "email_unknown" };
}

/** Finds the meeting a lifecycle event refers to, following a reschedule chain. */
async function findMeeting(
  data: ScopedDb,
  uid: string,
  previousUid: string | null,
): Promise<Meeting | undefined> {
  const byUid = await data.meetings.findFirst({
    where: (t) => and(eq(t.provider, "cal_com"), eq(t.externalId, uid)),
  });
  if (byUid || !previousUid) return byUid;

  // A reschedule names the booking it replaces. Following the chain is what
  // keeps one booking that moved twice as one meeting row rather than three.
  return data.meetings.findFirst({
    where: (t) => and(eq(t.provider, "cal_com"), eq(t.externalId, previousUid)),
  });
}

export async function applyCalcomEvent(
  data: ScopedDb,
  input: ApplyInput,
): Promise<ApplyOutcome> {
  const now = input.now ?? new Date();
  const event = input.event;

  if (event.kind === "ignored") return { kind: "ignored", trigger: event.trigger };

  if (event.kind === "booked" || event.kind === "rescheduled") {
    // The meeting is looked for *before* the lead, and that order matters. A
    // reschedule carries whatever metadata Cal.com happened to keep, and often
    // not the `ref` the original booking had — but a booking we already own
    // already knows whose it is. Re-matching from scratch would drop the move
    // as "unmatched" and leave the operator with a meeting at the old time.
    const existing = await findMeeting(data, event.uid, event.previousUid);

    let leadId: string;
    if (existing) {
      leadId = existing.leadId;
    } else {
      const resolved = await resolveLead(data, event);
      if ("failure" in resolved) return { kind: "unmatched", reason: resolved.failure };
      leadId = resolved.leadId;
    }

    const meetingEvent: MeetingEvent =
      event.kind === "rescheduled" || existing ? "rescheduled" : "booked";

    const values = {
      leadId,
      provider: "cal_com" as const,
      externalId: event.uid,
      title: event.title,
      startAt: event.startAt,
      endAt: event.endAt,
      attendeeEmail: event.attendeeEmail,
      status: MEETING_POLICY[meetingEvent].status,
    };

    let meeting: Meeting;
    if (existing) {
      // Times changed, so any brief written against the old slot is stale and
      // the reminder task for the old time has to be re-raised. Both are cleared
      // here rather than in the jobs, so a reschedule that arrives while the
      // brief job is queued still ends up consistent.
      const updated = await data.meetings.update(
        existing.id,
        {
          ...values,
          ...(existing.startAt.getTime() === event.startAt.getTime()
            ? {}
            : { brief: null, briefGeneratedAt: null }),
        },
        "meeting.rescheduled",
      );
      if (!updated) return { kind: "unknown_booking", uid: event.uid };
      meeting = updated;

      if (existing.startAt.getTime() !== event.startAt.getTime()) {
        await clearMeetingTasks(data, existing.id, ["meeting_reminder"]);
      }
    } else {
      meeting = await insertMeeting(data, values);
    }

    const stage = await moveStage(data, leadId, meetingEvent);
    const taskCreated = await raiseTask(data, meeting, meetingEvent, now);

    await data.activities.insert(
      {
        leadId,
        actor: "system",
        type: meetingEvent === "booked" ? "meeting_booked" : "meeting_rescheduled",
        summary:
          meetingEvent === "booked"
            ? `Booked ${describe(event.title, event.startAt)}.`
            : `Moved ${describe(event.title, event.startAt)}.`,
        metadata: { meetingId: meeting.id, uid: event.uid, provider: "cal_com" },
      },
      "meeting.activity",
    );

    return { kind: "applied", meeting, event: meetingEvent, stage, taskCreated };
  }

  // Cancelled, no-show and ended all address a booking that should already
  // exist. One that does not is not an error: Cal.com is also used for meetings
  // this system never booked.
  const meeting = await findMeeting(data, event.uid, null);
  if (!meeting) return { kind: "unknown_booking", uid: event.uid };

  const meetingEvent: MeetingEvent =
    event.kind === "cancelled"
      ? "cancelled"
      : event.kind === "no_show"
        ? "no_show"
        : "completed";

  const updated = await data.meetings.update(
    meeting.id,
    { status: MEETING_POLICY[meetingEvent].status },
    `meeting.${meetingEvent}`,
  );
  if (!updated) return { kind: "unknown_booking", uid: event.uid };

  // A cancelled meeting's reminder is noise. The outcome task is left alone —
  // it is only ever raised after the fact.
  if (meetingEvent === "cancelled") {
    await clearMeetingTasks(data, meeting.id, ["meeting_reminder"]);
  }

  const stage = await moveStage(data, meeting.leadId, meetingEvent);
  const taskCreated = await raiseTask(data, updated, meetingEvent, now);

  await data.activities.insert(
    {
      leadId: meeting.leadId,
      actor: "system",
      type: `meeting_${meetingEvent}`,
      summary: summaryFor(meetingEvent, updated.title, updated.startAt, stage),
      metadata: { meetingId: meeting.id, uid: event.uid, provider: "cal_com" },
    },
    "meeting.activity",
  );

  return { kind: "applied", meeting: updated, event: meetingEvent, stage, taskCreated };
}

/* -------------------------------------------------------------------------
 * The pieces every branch shares
 * ---------------------------------------------------------------------- */

/**
 * Inserts, and survives losing the race to a concurrent delivery.
 *
 * The unique index on `(workspaceId, provider, externalId)` is the guard;
 * catching its violation and re-reading is how a second worker that got past
 * the webhook claim still ends up with one meeting rather than an error.
 */
async function insertMeeting(
  data: ScopedDb,
  values: Parameters<ScopedDb["meetings"]["insert"]>[0],
): Promise<Meeting> {
  try {
    return await data.meetings.insert(values, "meeting.booked");
  } catch (cause) {
    if (!isUniqueViolation(cause)) throw cause;

    const existing = await data.meetings.findFirst({
      where: (t) =>
        and(eq(t.provider, "cal_com"), eq(t.externalId, String(values.externalId))),
    });
    if (existing) return existing;
    throw cause;
  }
}

/** Applies `stage.ts`'s table. Returns the stage written, or null. */
async function moveStage(
  data: ScopedDb,
  leadId: string,
  event: MeetingEvent,
): Promise<string | null> {
  const lead = await data.leads.findById(leadId);
  if (!lead) return null;

  const target = stageFor(event, lead.stage);
  if (!target) return null;

  await data.leads.update(lead.id, { stage: target }, `lead.meeting_${event}`);
  return target;
}

/**
 * Raises the task this event calls for, if any.
 *
 * Idempotent through the `(meetingId, type)` unique index rather than a check:
 * a redelivered cancellation must not produce a second "they cancelled" task.
 */
async function raiseTask(
  data: ScopedDb,
  meeting: Meeting,
  event: MeetingEvent,
  now: Date,
): Promise<boolean> {
  const spec = MEETING_POLICY[event].task;
  if (!spec) return false;

  try {
    await data.tasks.insert(
      {
        leadId: meeting.leadId,
        meetingId: meeting.id,
        type: spec.type,
        title: spec.title,
        dueAt: now,
      },
      "task.meeting",
    );
    return true;
  } catch (cause) {
    if (isUniqueViolation(cause)) return false;
    throw cause;
  }
}

/** Completes open tasks of the given types for a meeting whose time moved. */
async function clearMeetingTasks(
  data: ScopedDb,
  meetingId: string,
  types: string[],
): Promise<void> {
  const open = await data.tasks.findMany({
    where: (t) => eq(t.meetingId, meetingId),
  });

  for (const task of open) {
    if (!types.includes(task.type) || task.completedAt) continue;
    // Completed, not deleted: the task row is the evidence that the operator
    // was reminded, and `meeting.tick` re-raises a fresh one for the new time.
    await data.tasks.update(task.id, { completedAt: new Date() }, "task.superseded");
  }
}

/* -------------------------------------------------------------------------
 * Sentences for the timeline
 * ---------------------------------------------------------------------- */

function describe(title: string | null, startAt: Date): string {
  const when = startAt.toISOString().replace("T", " ").slice(0, 16);
  return title ? `“${title}” for ${when} UTC` : `a meeting for ${when} UTC`;
}

function summaryFor(
  event: MeetingEvent,
  title: string | null,
  startAt: Date,
  stage: string | null,
): string {
  switch (event) {
    case "cancelled":
      return stage
        ? `Cancelled ${describe(title, startAt)}. Moved back to ${stage} — the sequence stays stopped.`
        : `Cancelled ${describe(title, startAt)}.`;
    case "no_show":
      return `They did not attend ${describe(title, startAt)}.`;
    case "completed":
      return `Finished ${describe(title, startAt)}.`;
    case "booked":
      return `Booked ${describe(title, startAt)}.`;
    case "rescheduled":
      return `Moved ${describe(title, startAt)}.`;
  }
}
