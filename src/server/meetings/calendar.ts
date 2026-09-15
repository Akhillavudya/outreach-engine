import { and, eq, ne } from "drizzle-orm";

import {
  calendarEventId,
  CALENDAR_SCOPE,
  CalendarError,
  createCalendarClient,
  type CalendarClient,
  type CalendarEvent,
} from "@/server/clients/google";
import type { ScopedDb } from "@/server/db/scoped";
import {
  accessTokenFor,
  markCalendarBlocked,
  markCalendarHealthy,
  type Mailbox,
} from "@/server/sending/mailbox";

import { MEETING_POLICY, stageFor, type MeetingEvent } from "./stage";

/**
 * Google Calendar, both directions — `PLAN.md` §8 Phase 8: "Google Calendar
 * two-way sync."
 *
 * ## What each direction is for
 *
 * **Push** exists because Cal.com's confirmation email is not a calendar. The
 * operator's day is whatever their calendar says, and a booking this system
 * knows about but their calendar does not is a call they will miss.
 *
 * **Pull** exists because the operator is a person with a mouse. They will drag
 * the event to a better time or delete it after a phone call, and if the app
 * cannot see that, it goes on reminding them about a meeting that moved and
 * reporting a call that never happened. Cal.com does not learn about a change
 * made directly in Google either, so this is the only path that closes it.
 *
 * ## The loop guard
 *
 * Naively, these two fight: push writes an event, the next pull sees a changed
 * event, and a handler that cannot tell its own writes from the operator's
 * pushes again, forever. `meetings.googleSyncedAt` records when *we* last wrote,
 * and {@link pullCalendarChanges} ignores any remote change that is not strictly
 * newer. See `docs/DECISIONS.md` D41.
 */

/** Whether this mailbox's grant includes the Phase 8 calendar scope. */
export function canSyncCalendar(mailbox: Pick<Mailbox, "grantedScopes">): boolean {
  return (mailbox.grantedScopes ?? "").split(/\s+/).includes(CALENDAR_SCOPE);
}

/**
 * The mailbox meetings are written to.
 *
 * The same rule `resolveSendingMailbox` follows, and for the same reason: with
 * one mailbox the answer is obvious, and with several, guessing would put the
 * operator's calls on a calendar they do not watch. Refusing is the honest
 * outcome, and the settings screen is where they say which.
 */
export async function calendarMailbox(data: ScopedDb): Promise<Mailbox | null> {
  const connected = await data.mailboxes.findMany({
    where: (t) => ne(t.status, "disconnected"),
    limit: 2,
  });
  return connected.length === 1 ? (connected[0] ?? null) : null;
}

export interface CalendarDeps {
  client?: CalendarClient;
  now?: Date;
}

export type PushOutcome =
  | { kind: "written"; eventId: string }
  | { kind: "removed" }
  /**
   * No mailbox, no calendar grant, nothing to write, or a calendar Google will
   * not let this account use. Not a failure — and specifically not something
   * that may interfere with sending.
   */
  | {
      kind: "skipped";
      reason: "no_mailbox" | "no_scope" | "no_event" | "calendar_blocked";
    };

/**
 * Makes Google's calendar match one meeting.
 *
 * Idempotent by construction: the event id is derived from the meeting id, so
 * a redelivered job overwrites the event it wrote last time instead of adding
 * a second one — §0 rule 7 without a check-then-write.
 */
export async function pushMeetingToCalendar(
  data: ScopedDb,
  meetingId: string,
  deps: CalendarDeps = {},
): Promise<PushOutcome> {
  const now = deps.now ?? new Date();

  const meeting = await data.meetings.findById(meetingId);
  if (!meeting) return { kind: "skipped", reason: "no_event" };

  const mailbox = await calendarMailbox(data);
  if (!mailbox) return { kind: "skipped", reason: "no_mailbox" };
  if (!canSyncCalendar(mailbox)) return { kind: "skipped", reason: "no_scope" };

  const client = deps.client ?? createCalendarClient();
  const { accessToken } = await accessTokenFor(data, mailbox);
  const eventId = meeting.googleEventId ?? calendarEventId(meeting.id);

  const shouldExist =
    MEETING_POLICY[statusToEvent(meeting.status)].keepsCalendarEvent &&
    meeting.status !== "cancelled";

  try {
    if (!shouldExist) {
      await client.deleteEvent({
        accessToken,
        calendarId: mailbox.calendarId,
        eventId,
      });
      await data.meetings.update(
        meeting.id,
        { googleEventId: null, googleSyncedAt: now },
        "meeting.calendar_removed",
      );
      await markCalendarHealthy(data, mailbox.id);
      return { kind: "removed" };
    }

    const lead = await data.leads.findById(meeting.leadId);
    const name = [lead?.firstName, lead?.lastName].filter(Boolean).join(" ").trim();

    const event = await client.upsertEvent({
      accessToken,
      calendarId: mailbox.calendarId,
      event: {
        id: eventId,
        summary:
          meeting.title ?? `Call with ${name || meeting.attendeeEmail || "a prospect"}`,
        // The brief is not put in the description: it can be long, it is
        // regenerated, and a calendar event is not a document store. The event
        // points back at the app, which always has the current version.
        description: briefLink(meeting.leadId),
        startAt: meeting.startAt,
        endAt: meeting.endAt,
        attendeeEmail: meeting.attendeeEmail,
      },
    });

    await data.meetings.update(
      meeting.id,
      { googleEventId: event.id, googleSyncedAt: now },
      "meeting.calendar_written",
    );

    await markCalendarHealthy(data, mailbox.id);

    return { kind: "written", eventId: event.id };
  } catch (cause) {
    if (cause instanceof CalendarError && cause.needsAttention) {
      // Recorded against the *calendar*, never against `status`. Sending works
      // fine on a grant that cannot reach a calendar, and the previous version
      // of this line marked the mailbox degraded — which `evaluateSendChecks`
      // reads as "do not send", stopping all outreach over a calendar problem.
      // That was exactly the outcome the comment here claimed to be avoiding.
      await markCalendarBlocked(data, mailbox.id, cause.message);
      // Returned rather than thrown. A grant with no calendar scope, and an
      // account with no calendar at all, are both terminal until a human acts:
      // five retries would produce five identical 403s and a dead-letter that
      // says nothing the settings screen does not already say.
      return { kind: "skipped", reason: "calendar_blocked" };
    }
    throw cause;
  }
}

/** A relative link, resolved by whoever reads the calendar event. */
function briefLink(leadId: string): string {
  return `Prospect: /leads?lead=${leadId}`;
}

export interface PullResult {
  /** Remote events examined. */
  examined: number;
  /** Meetings whose time this pull changed. */
  moved: number;
  /** Meetings this pull cancelled. */
  cancelled: number;
  /** True when Google expired the stored token and a full list was needed. */
  resynced: boolean;
}

/**
 * Reads changes made in Google back into `meetings`.
 *
 * Only events this system wrote are considered — a meeting is found by its
 * `googleEventId`, so the operator's dentist appointment is examined and
 * ignored rather than becoming a prospect record.
 */
export async function pullCalendarChanges(
  data: ScopedDb,
  mailboxId: string,
  deps: CalendarDeps = {},
): Promise<PullResult> {
  const now = deps.now ?? new Date();
  const result: PullResult = { examined: 0, moved: 0, cancelled: 0, resynced: false };

  const mailbox = await data.mailboxes.findById(mailboxId);
  if (!mailbox || !canSyncCalendar(mailbox)) return result;

  const client = deps.client ?? createCalendarClient();
  const { accessToken } = await accessTokenFor(data, mailbox);

  // The first pull, and every pull after an expiry, looks back a week: far
  // enough to catch a meeting moved while the worker was down, short enough
  // that a five-year-old calendar is not walked every time.
  const since = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1_000);

  let changes;
  try {
    changes = await client.listChanged({
      accessToken,
      calendarId: mailbox.calendarId,
      syncToken: mailbox.calendarSyncToken,
      since,
    });
  } catch (cause) {
    if (!(cause instanceof CalendarError) || cause.kind !== "sync_token_expired") {
      if (cause instanceof CalendarError && cause.needsAttention) {
        // Same rule as the push path: a calendar fault is recorded against the
        // calendar. Nothing here may make the mailbox stop sending.
        await markCalendarBlocked(data, mailbox.id, cause.message);
        return result;
      }
      throw cause;
    }

    // §5's documented fallback shape, borrowed from `mailbox.sync`: an expired
    // cursor is an instruction to re-list, not a failure to report.
    result.resynced = true;
    changes = await client.listChanged({
      accessToken,
      calendarId: mailbox.calendarId,
      since,
    });
  }

  for (const event of changes.events) {
    result.examined += 1;
    const applied = await applyRemoteEvent(data, event, now);
    if (applied === "moved") result.moved += 1;
    if (applied === "cancelled") result.cancelled += 1;
  }

  await data.mailboxes.update(
    mailbox.id,
    {
      calendarSyncToken: changes.nextSyncToken ?? mailbox.calendarSyncToken,
      calendarSyncedAt: now,
      // A pull that completed is proof the calendar works again.
      calendarStatus: "healthy",
      calendarError: null,
    },
    "mailbox.calendar_synced",
  );

  return result;
}

type RemoteOutcome = "moved" | "cancelled" | "ignored";

async function applyRemoteEvent(
  data: ScopedDb,
  event: CalendarEvent,
  now: Date,
): Promise<RemoteOutcome> {
  const meeting = await data.meetings.findFirst({
    where: (t) => eq(t.googleEventId, event.id),
  });
  if (!meeting) return "ignored";

  // The loop guard. `updatedAt` not strictly newer than our own last write means
  // this change *is* our own last write coming back.
  if (
    event.updatedAt &&
    meeting.googleSyncedAt &&
    event.updatedAt.getTime() <= meeting.googleSyncedAt.getTime()
  ) {
    return "ignored";
  }

  if (event.status === "cancelled") {
    if (meeting.status === "cancelled") return "ignored";

    await data.meetings.update(
      meeting.id,
      { status: "cancelled", googleEventId: null, googleSyncedAt: now },
      "meeting.cancelled_in_calendar",
    );
    await applyRemoteConsequences(data, meeting.id, meeting.leadId, "cancelled", now);
    return "cancelled";
  }

  const moved =
    event.startAt !== null &&
    event.endAt !== null &&
    (event.startAt.getTime() !== meeting.startAt.getTime() ||
      event.endAt.getTime() !== meeting.endAt.getTime());

  if (!moved || !event.startAt || !event.endAt) return "ignored";

  await data.meetings.update(
    meeting.id,
    {
      startAt: event.startAt,
      endAt: event.endAt,
      status: "rescheduled",
      googleSyncedAt: now,
      // The brief was written about a different slot's context. Cheaper to
      // regenerate than to be subtly wrong on a call.
      brief: null,
      briefGeneratedAt: null,
    },
    "meeting.moved_in_calendar",
  );

  await data.activities.insert(
    {
      leadId: meeting.leadId,
      actor: "user",
      type: "meeting_rescheduled",
      summary: `Moved in Google Calendar to ${event.startAt.toISOString().replace("T", " ").slice(0, 16)} UTC.`,
      metadata: { meetingId: meeting.id, source: "google_calendar" },
    },
    "meeting.activity",
  );

  await clearReminders(data, meeting.id);

  return "moved";
}

/**
 * Stage and task for a change that arrived from Google rather than Cal.com.
 *
 * Deliberately routed through the same `stage.ts` table as the webhook path —
 * a meeting cancelled in Google Calendar and one cancelled in Cal.com must have
 * identical consequences, or the operator learns to distrust both.
 */
async function applyRemoteConsequences(
  data: ScopedDb,
  meetingId: string,
  leadId: string,
  event: MeetingEvent,
  now: Date,
): Promise<void> {
  const lead = await data.leads.findById(leadId);
  const target = lead ? stageFor(event, lead.stage) : null;

  if (lead && target) {
    await data.leads.update(lead.id, { stage: target }, `lead.meeting_${event}`);
  }

  const spec = MEETING_POLICY[event].task;
  if (spec) {
    try {
      await data.tasks.insert(
        { leadId, meetingId, type: spec.type, title: spec.title, dueAt: now },
        "task.meeting",
      );
    } catch {
      // The `(meetingId, type)` unique index already has one. Nothing to do.
    }
  }

  await data.activities.insert(
    {
      leadId,
      actor: "user",
      type: `meeting_${event}`,
      summary: target
        ? `Cancelled in Google Calendar. Moved back to ${target} — the sequence stays stopped.`
        : "Cancelled in Google Calendar.",
      metadata: { meetingId, source: "google_calendar" },
    },
    "meeting.activity",
  );

  await clearReminders(data, meetingId);
}

/** Completes the reminder for a meeting that moved or stopped existing. */
async function clearReminders(data: ScopedDb, meetingId: string): Promise<void> {
  const open = await data.tasks.findMany({
    where: (t) => and(eq(t.meetingId, meetingId), eq(t.type, "meeting_reminder")),
  });

  for (const task of open) {
    if (task.completedAt) continue;
    await data.tasks.update(task.id, { completedAt: new Date() }, "task.superseded");
  }
}

/** `meetings.status` read back as the lifecycle event that produced it. */
function statusToEvent(status: string): MeetingEvent {
  switch (status) {
    case "cancelled":
      return "cancelled";
    case "no_show":
      return "no_show";
    case "completed":
      return "completed";
    case "rescheduled":
      return "rescheduled";
    default:
      return "booked";
  }
}
