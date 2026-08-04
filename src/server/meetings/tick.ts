import { and, gte, inArray, isNull, lt, lte } from "drizzle-orm";

import type { ScopedDb } from "@/server/db/scoped";
import { isUniqueViolation } from "@/server/leads/repository";

/**
 * `meeting.tick` — the part of Phase 8 that runs on a clock rather than on an
 * event: "Reminder tasks. No-show handling." (`PLAN.md` §8 Phase 8.)
 *
 * Three jobs, one pass, because they read the same rows:
 *
 *  1. **Prep.** A meeting starting inside {@link BRIEF_LEAD_TIME_MS} with no
 *     brief yet is handed to `meeting.brief`. Generated ahead of time rather
 *     than on view, because the operator opening `/meetings` two minutes before
 *     a call should not be waiting on a model.
 *  2. **Remind.** A task, due at the meeting's start.
 *  3. **Chase.** A meeting whose end time passed {@link OUTCOME_GRACE_MS} ago
 *     and which is still marked as scheduled gets an outcome task.
 *
 * ## Why the tick never decides the outcome itself
 *
 * It would be easy to mark a meeting `completed` once its end time passes, and
 * it would be wrong: this system has no way of knowing whether anyone joined.
 * Marking it complete would inflate Phase 9's numbers with calls that never
 * happened, and marking it `no_show` would libel prospects who did show up. So
 * the tick raises a question and the operator answers it — Cal.com's own
 * `BOOKING_NO_SHOW_UPDATED` answers it too, when they use that feature.
 *
 * Every write is idempotent through the `(meetingId, type)` unique index added
 * in migration 0007. The tick runs ninety-six times a day over the same meeting
 * and must mint exactly one reminder.
 */

/** How far ahead a brief is generated. */
export const BRIEF_LEAD_TIME_MS = 24 * 60 * 60 * 1_000;

/** How far ahead the reminder task appears. */
export const REMINDER_LEAD_TIME_MS = 24 * 60 * 60 * 1_000;

/**
 * How long after a meeting ends before asking how it went.
 *
 * Two hours: long enough that a call which overran is not interrupted by a
 * task asking whether it happened, short enough to be answered the same day
 * while the operator still remembers.
 */
export const OUTCOME_GRACE_MS = 2 * 60 * 60 * 1_000;

/** Statuses that mean "this meeting is still expected to happen". */
const LIVE = ["scheduled", "rescheduled"] as const;

export interface TickResult {
  /** Meeting ids that need a brief. The caller fans these out. */
  briefsNeeded: string[];
  remindersCreated: number;
  outcomeTasksCreated: number;
}

export async function tickMeetings(
  data: ScopedDb,
  now: Date = new Date(),
): Promise<TickResult> {
  const result: TickResult = {
    briefsNeeded: [],
    remindersCreated: 0,
    outcomeTasksCreated: 0,
  };

  const briefHorizon = new Date(now.getTime() + BRIEF_LEAD_TIME_MS);
  const reminderHorizon = new Date(now.getTime() + REMINDER_LEAD_TIME_MS);
  const outcomeCutoff = new Date(now.getTime() - OUTCOME_GRACE_MS);

  // --- 1. Briefs ----------------------------------------------------------
  const needingBrief = await data.meetings.findMany({
    where: (t) =>
      and(
        inArray(t.status, LIVE),
        isNull(t.brief),
        gte(t.startAt, now),
        lte(t.startAt, briefHorizon),
      ),
    orderBy: (t) => t.startAt,
    limit: 50,
  });

  result.briefsNeeded = needingBrief.map((meeting) => meeting.id);

  // --- 2. Reminders -------------------------------------------------------
  const upcoming = await data.meetings.findMany({
    where: (t) =>
      and(inArray(t.status, LIVE), gte(t.startAt, now), lte(t.startAt, reminderHorizon)),
    orderBy: (t) => t.startAt,
    limit: 100,
  });

  for (const meeting of upcoming) {
    const lead = await data.leads.findById(meeting.leadId);
    const who = [lead?.firstName, lead?.lastName].filter(Boolean).join(" ").trim();

    const created = await raise(data, {
      leadId: meeting.leadId,
      meetingId: meeting.id,
      type: "meeting_reminder",
      title: who ? `Call with ${who} — read the brief` : "Upcoming call — read the brief",
      // Due at the start, not at the reminder's creation: the task list sorts
      // by `dueAt`, and a reminder created a day early that claims to be due
      // now would sit above things that genuinely are.
      dueAt: meeting.startAt,
    });
    if (created) result.remindersCreated += 1;
  }

  // --- 3. Outcomes --------------------------------------------------------
  const finished = await data.meetings.findMany({
    where: (t) => and(inArray(t.status, LIVE), lt(t.endAt, outcomeCutoff)),
    orderBy: (t) => t.endAt,
    limit: 100,
  });

  for (const meeting of finished) {
    const created = await raise(data, {
      leadId: meeting.leadId,
      meetingId: meeting.id,
      type: "meeting_outcome",
      title: "How did the call go? Mark it done, or a no-show",
      dueAt: meeting.endAt,
    });
    if (created) result.outcomeTasksCreated += 1;
  }

  return result;
}

/** Inserts a task, or reports that the unique index already had one. */
async function raise(
  data: ScopedDb,
  values: {
    leadId: string;
    meetingId: string;
    type: string;
    title: string;
    dueAt: Date;
  },
): Promise<boolean> {
  try {
    await data.tasks.insert(values, "task.meeting");
    return true;
  } catch (cause) {
    if (isUniqueViolation(cause)) return false;
    throw cause;
  }
}
