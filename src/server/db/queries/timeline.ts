import "server-only";

import { and, eq, sql } from "drizzle-orm";

import { db } from "../index";
import {
  activities,
  companies,
  emailEvents,
  leadTags,
  leads,
  meetings,
  messages,
  replies,
  tags,
  tasks,
  users,
} from "../schema";

/**
 * The lead detail view — `PLAN.md` §7's signature element: "a single vertical
 * activity timeline that merges every message, open, reply, task, and stage
 * change into one chronological column. One screen answers 'what is going on
 * with this person' completely."
 *
 * §4 says `activities` is "the last-interaction timeline" and that every state
 * change writes there, which is true and is not sufficient on its own. An
 * activity row is a sentence; the timeline also has to show the subject line
 * that was sent, the words the prospect replied with, and when the meeting
 * starts. Those live in `messages`, `replies` and `meetings`, so the timeline
 * is a union across all six sources rather than a read of one.
 *
 * The alternative — denormalising message bodies into `activities.metadata` —
 * would put a second copy of every email in a table §3.2's purge does not
 * currently reach. Reading from the source keeps deletion honest.
 *
 * Scoping follows the same rule as `./leads.ts`: every branch filters on both
 * `lead_id` and `workspace_id`, so no branch can contribute a row from another
 * tenant even if the lead id were guessed.
 */

export type TimelineKind =
  "activity" | "message" | "reply" | "email_event" | "meeting" | "task";

export interface TimelineEntry {
  kind: TimelineKind;
  id: string;
  occurredAt: Date;
  /** `system` | `user` | `ai` | `lead`. Drives the glyph in the left gutter. */
  actor: string;
  /** Machine-readable subtype, e.g. `stage_changed`, `open`, `positive`. */
  type: string;
  title: string;
  /** Body text where there is one: a reply snippet, a message preview. */
  detail: string | null;
  /** Status word shown as a chip — `sent`, `skipped`, `cancelled`. */
  status: string | null;
}

/**
 * Entries returned per lead.
 *
 * A long-running prospect accumulates opens indefinitely, and rendering all of
 * them would make the one screen that answers "what is going on" the slowest
 * screen in the app. Newest first, so the cap drops the least interesting end.
 */
export const TIMELINE_LIMIT = 200;

interface RawEntry {
  kind: string;
  id: string;
  occurred_at: Date | string;
  actor: string;
  type: string;
  title: string | null;
  detail: string | null;
  status: string | null;
}

/**
 * Everything that has happened to one lead, newest first.
 *
 * @returns An empty array when the lead does not exist or belongs to another
 *   workspace — the caller has already established the scope, and a timeline
 *   query is not the place to discover otherwise.
 */
export async function leadTimeline(
  workspaceId: string,
  leadId: string,
  limit = TIMELINE_LIMIT,
): Promise<TimelineEntry[]> {
  const scope = (table: { workspaceId: unknown; leadId: unknown }) =>
    sql`${table.leadId} = ${leadId} and ${table.workspaceId} = ${workspaceId}`;

  const branches = [
    // Stage changes, enrolments, imports — the narrative layer §4 requires
    // every state change to write.
    sql`select 'activity'::text as kind, ${activities.id}::text as id, ${activities.createdAt} as occurred_at,
        ${activities.actor}::text as actor, ${activities.type}::text as type,
        ${activities.summary}::text as title, null::text as detail, null::text as status
        from ${activities} where ${scope(activities)}`,

    // Outbound and inbound mail. `coalesce` picks the moment that actually
    // happened: a sent message is placed when it sent, a scheduled one when it
    // is due, and a draft when it was written — otherwise unsent drafts would
    // all pile up at the epoch.
    sql`select 'message'::text as kind, ${messages.id}::text as id,
        coalesce(${messages.sentAt}, ${messages.scheduledAt}, ${messages.createdAt}) as occurred_at,
        case when ${messages.direction} = 'inbound' then 'lead' else 'system' end::text as actor,
        ${messages.channel}::text as type,
        coalesce(nullif(${messages.subject}, ''), '(no subject)')::text as title,
        left(coalesce(${messages.bodyText}, ''), 400)::text as detail,
        coalesce(${messages.skipReason}::text, ${messages.status}::text) as status
        from ${messages} where ${scope(messages)}`,

    sql`select 'reply'::text as kind, ${replies.id}::text as id, ${replies.receivedAt} as occurred_at,
        'lead'::text as actor, coalesce(${replies.intent}::text, 'unclassified') as type,
        ('Reply from ' || ${replies.fromEmail}::text)::text as title,
        left(coalesce(${replies.snippet}, ${replies.bodyText}, ''), 400)::text as detail,
        ${replies.intent}::text as status
        from ${replies} where ${scope(replies)}`,

    // Opens and clicks reach the lead only through the message they belong to,
    // so this branch joins rather than filtering directly — and the join
    // carries the workspace equality as well as the key.
    sql`select 'email_event'::text as kind, ${emailEvents.id}::text as id, ${emailEvents.occurredAt} as occurred_at,
        'lead'::text as actor, ${emailEvents.type}::text as type,
        ${emailEvents.type}::text as title, ${emailEvents.url}::text as detail, null::text as status
        from ${emailEvents}
        join ${messages} on ${messages.id} = ${emailEvents.messageId}
          and ${messages.workspaceId} = ${emailEvents.workspaceId}
        where ${messages.leadId} = ${leadId} and ${emailEvents.workspaceId} = ${workspaceId}`,

    sql`select 'meeting'::text as kind, ${meetings.id}::text as id, ${meetings.startAt} as occurred_at,
        'lead'::text as actor, ${meetings.provider}::text as type,
        ('Meeting ' || ${meetings.status}::text)::text as title,
        ${meetings.attendeeEmail}::text as detail, ${meetings.status}::text as status
        from ${meetings} where ${scope(meetings)}`,

    // Tasks are placed at completion where they have one, so a finished task
    // reads as something that happened rather than something still owed.
    sql`select 'task'::text as kind, ${tasks.id}::text as id,
        coalesce(${tasks.completedAt}, ${tasks.dueAt}, ${tasks.createdAt}) as occurred_at,
        'user'::text as actor, ${tasks.type}::text as type, ${tasks.title}::text as title,
        null::text as detail,
        case when ${tasks.completedAt} is null then 'open' else 'done' end::text as status
        from ${tasks} where ${scope(tasks)}`,
  ];

  const union = sql.join(branches, sql` union all `);
  // `id desc` after the timestamp keeps the order stable: several events can
  // share a millisecond, and a timeline that reshuffles on refresh reads as a
  // bug in the data rather than in the sort.
  const statement = sql`select * from (${union}) as timeline order by occurred_at desc, id desc limit ${limit}`;

  const rows = (await db.execute(statement)) as unknown as RawEntry[];

  return rows.map((row) => ({
    kind: row.kind as TimelineKind,
    id: row.id,
    occurredAt:
      row.occurred_at instanceof Date ? row.occurred_at : new Date(row.occurred_at),
    actor: row.actor,
    type: row.type,
    title: row.title ?? row.type,
    detail: row.detail || null,
    status: row.status,
  }));
}

export interface LeadDetail {
  id: string;
  firstName: string | null;
  lastName: string | null;
  title: string | null;
  email: string | null;
  emailStatus: string;
  emailVerifiedAt: Date | null;
  phone: string | null;
  linkedinUrl: string | null;
  stage: string;
  score: number;
  source: string;
  sourceDetail: string | null;
  consentBasis: string;
  acquiredAt: Date;
  city: string | null;
  country: string | null;
  timezone: string | null;
  doNotContact: boolean;
  notes: string | null;
  createdAt: Date;
  updatedAt: Date;
  ownerId: string | null;
  ownerName: string | null;
  companyId: string | null;
  companyName: string | null;
  companyDomain: string | null;
  companyIndustry: string | null;
  companySizeBucket: string | null;
  tags: { id: string; name: string; color: string }[];
}

/** The header half of the drawer: the lead, its company, its owner, its tags. */
export async function leadDetail(
  workspaceId: string,
  leadId: string,
): Promise<LeadDetail | null> {
  const rows = await db
    .select({
      id: leads.id,
      firstName: leads.firstName,
      lastName: leads.lastName,
      title: leads.title,
      email: leads.email,
      emailStatus: leads.emailStatus,
      emailVerifiedAt: leads.emailVerifiedAt,
      phone: leads.phone,
      linkedinUrl: leads.linkedinUrl,
      stage: leads.stage,
      score: leads.score,
      source: leads.source,
      sourceDetail: leads.sourceDetail,
      consentBasis: leads.consentBasis,
      acquiredAt: leads.acquiredAt,
      city: leads.city,
      country: leads.country,
      timezone: leads.timezone,
      doNotContact: leads.doNotContact,
      notes: leads.notes,
      createdAt: leads.createdAt,
      updatedAt: leads.updatedAt,
      ownerId: leads.ownerId,
      ownerName: users.name,
      companyId: leads.companyId,
      companyName: companies.name,
      companyDomain: companies.domain,
      companyIndustry: companies.industry,
      companySizeBucket: companies.sizeBucket,
      tags: sql<{ id: string; name: string; color: string }[]>`(
        select coalesce(
          json_agg(json_build_object('id', t.id, 'name', t.name, 'color', t.color) order by t.name),
          '[]'::json
        )
        from ${leadTags} lt
        join ${tags} t on t.id = lt.tag_id and t.workspace_id = lt.workspace_id
        where lt.lead_id = ${leads.id} and lt.workspace_id = ${leads.workspaceId}
      )`,
    })
    .from(leads)
    .leftJoin(
      companies,
      and(
        eq(companies.id, leads.companyId),
        eq(companies.workspaceId, leads.workspaceId),
      ),
    )
    .leftJoin(
      users,
      and(eq(users.id, leads.ownerId), eq(users.workspaceId, leads.workspaceId)),
    )
    .where(and(eq(leads.id, leadId), eq(leads.workspaceId, workspaceId)))
    .limit(1);

  return (rows[0] as LeadDetail | undefined) ?? null;
}
