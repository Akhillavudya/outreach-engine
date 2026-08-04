import "server-only";

import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  lt,
  ne,
  or,
  sql,
} from "drizzle-orm";

import { db } from "../index";
import { companies, leads, mailboxes, meetings } from "../schema";

/**
 * Reads for Phase 8 — `PLAN.md` §8 Phase 8.
 *
 * Two kinds of query live here, for the two reasons §2 allows repository SQL:
 *
 *  - **Cross-workspace worker reads.** `calendar.sync` and `meeting.tick` are
 *    crons that serve every tenant from one schedule, so they need the list of
 *    workspaces to visit *before* a scope exists. These return ids only —
 *    never tenant data — and every read that follows goes through `scopedDb`.
 *  - **Joins the scoped repository cannot express.** `/meetings` shows the
 *    lead's name and company beside each booking, which is a three-table join;
 *    `scopedDb` is deliberately single-table.
 */

/* -------------------------------------------------------------------------
 * Worker fan-out
 * ---------------------------------------------------------------------- */

export interface CalendarSyncCandidate {
  mailboxId: string;
  workspaceId: string;
}

/**
 * Mailboxes `calendar.sync` should poll.
 *
 * Mirrors `mailboxesForSync` in `./inbox.ts`, including its deliberate omission:
 * the calendar scope is **not** filtered here. A mailbox connected before Phase
 * 8 holds no calendar grant, and the operator needs to see it named in the log
 * and on the settings screen rather than have it quietly vanish from the list of
 * things being synced. The scope check happens in the handler, which can say so.
 */
export function mailboxesForCalendarSync(): Promise<CalendarSyncCandidate[]> {
  return db
    .select({ mailboxId: mailboxes.id, workspaceId: mailboxes.workspaceId })
    .from(mailboxes)
    .where(
      and(
        isNotNull(mailboxes.encryptedRefreshToken),
        ne(mailboxes.status, "disconnected"),
      ),
    );
}

/**
 * Workspaces with a meeting `meeting.tick` might have work for.
 *
 * Bounded by time rather than returning every tenant: a workspace whose last
 * booking was in March has nothing to remind anyone about, and the tick runs
 * ninety-six times a day.
 */
export async function workspacesWithLiveMeetings(
  from: Date,
  to: Date,
): Promise<string[]> {
  const rows = await db
    .selectDistinct({ workspaceId: meetings.workspaceId })
    .from(meetings)
    .where(
      and(
        inArray(meetings.status, ["scheduled", "rescheduled"]),
        gte(meetings.endAt, from),
        lt(meetings.startAt, to),
      ),
    );

  return rows.map((row) => row.workspaceId);
}

/* -------------------------------------------------------------------------
 * The `/meetings` screen
 * ---------------------------------------------------------------------- */

export interface MeetingRow {
  id: string;
  leadId: string;
  title: string | null;
  startAt: Date;
  endAt: Date;
  status: string;
  attendeeEmail: string | null;
  bookingUrl: string | null;
  googleEventId: string | null;
  brief: string | null;
  briefGeneratedAt: Date | null;
  leadFirstName: string | null;
  leadLastName: string | null;
  leadEmail: string | null;
  leadStage: string;
  companyName: string | null;
}

const MEETING_COLUMNS = {
  id: meetings.id,
  leadId: meetings.leadId,
  title: meetings.title,
  startAt: meetings.startAt,
  endAt: meetings.endAt,
  status: sql<string>`${meetings.status}::text`,
  attendeeEmail: meetings.attendeeEmail,
  bookingUrl: meetings.bookingUrl,
  googleEventId: meetings.googleEventId,
  brief: meetings.brief,
  briefGeneratedAt: meetings.briefGeneratedAt,
  leadFirstName: leads.firstName,
  leadLastName: leads.lastName,
  leadEmail: sql<string | null>`${leads.email}::text`,
  leadStage: sql<string>`${leads.stage}::text`,
  companyName: companies.name,
};

/**
 * Everything still ahead, soonest first.
 *
 * A cancelled meeting is excluded rather than shown struck through: the
 * upcoming list is a to-do, and something that is not happening does not belong
 * on it. It stays on the lead's timeline, which is the record.
 */
export function upcomingMeetings(
  workspaceId: string,
  now: Date,
  limit = 50,
): Promise<MeetingRow[]> {
  return db
    .select(MEETING_COLUMNS)
    .from(meetings)
    .innerJoin(leads, eq(leads.id, meetings.leadId))
    .leftJoin(companies, eq(companies.id, leads.companyId))
    .where(
      and(
        eq(meetings.workspaceId, workspaceId),
        gte(meetings.endAt, now),
        inArray(meetings.status, ["scheduled", "rescheduled"]),
      ),
    )
    .orderBy(asc(meetings.startAt))
    .limit(limit);
}

/**
 * Everything behind us, newest first — including what was cancelled.
 *
 * "Past" is two different things joined by `or`, which is why this is not simply
 * the inverse of {@link upcomingMeetings}: a call whose end time has passed, and
 * a call that will never happen regardless of its time. A booking cancelled for
 * next Tuesday belongs on this list today, because what the operator needs from
 * it — "did I do anything about this?" — is the past-tense question.
 *
 * **Composed from operators rather than a raw `sql` template.** The condition was
 * originally one `sql` fragment with the `Date` interpolated into it, and every
 * load of `/meetings` threw `The "string" argument must be of type string ...
 * Received an instance of Date`. A parameter inside a raw fragment carries no
 * column, so Drizzle has no mapper to run and hands the `Date` to the driver
 * untouched; `lt(meetings.endAt, now)` knows the column is a timestamp and
 * encodes it. Nothing here needed raw SQL — the fragment was never expressing
 * anything the operators could not.
 */
export function pastMeetings(
  workspaceId: string,
  now: Date,
  limit = 50,
): Promise<MeetingRow[]> {
  return db
    .select(MEETING_COLUMNS)
    .from(meetings)
    .innerJoin(leads, eq(leads.id, meetings.leadId))
    .leftJoin(companies, eq(companies.id, leads.companyId))
    .where(
      and(
        eq(meetings.workspaceId, workspaceId),
        or(
          lt(meetings.endAt, now),
          inArray(meetings.status, ["cancelled", "no_show", "completed"]),
        ),
      ),
    )
    .orderBy(desc(meetings.startAt))
    .limit(limit);
}
