import "server-only";

import { and, count, eq, gte, isNotNull, ne, sql } from "drizzle-orm";

import { db } from "../index";
import {
  campaigns,
  emailEvents,
  enrollments,
  leads,
  mailboxes,
  messages,
  replies,
} from "../schema";

/**
 * Reads for `mailbox.sync` and `/inbox` — `PLAN.md` §2 permits raw SQL "in
 * clearly named repository functions under `src/server/db/queries/`".
 *
 * Tenancy is carried by hand, as in the sibling files: every statement filters
 * `workspaceId`, and it is a required parameter rather than something derived
 * from the rows being read. The one exception is {@link mailboxesForSync},
 * which spans workspaces for the same reason `mailboxesDueForRefresh` does and
 * under the same two constraints — it returns ids only, and every write the
 * caller then performs goes through `scopedDb(workspaceId)`.
 */

export interface SyncCandidate {
  id: string;
  workspaceId: string;
}

/** The scope `mailbox.sync` cannot work without. */
export const GMAIL_READ_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

/**
 * Mailboxes the worker should poll for new mail.
 *
 * Disconnected mailboxes are excluded: the grant is dead, and polling it every
 * two minutes would fill the log with a failure the operator has already been
 * told about on the settings screen. Degraded ones are *included* — degraded
 * means Google was briefly unreachable, and the sync recovering on its own is
 * the desired outcome.
 *
 * The `gmail.readonly` filter is deliberately **not** applied here. A mailbox
 * connected before Phase 7 holds a send-only grant, and the operator needs to
 * see it named in the log and on the settings screen rather than have it quietly
 * vanish from the list of things being synced.
 */
export function mailboxesForSync(): Promise<SyncCandidate[]> {
  return db
    .select({ id: mailboxes.id, workspaceId: mailboxes.workspaceId })
    .from(mailboxes)
    .where(
      and(
        isNotNull(mailboxes.encryptedRefreshToken),
        ne(mailboxes.status, "disconnected"),
      ),
    )
    .orderBy(mailboxes.createdAt);
}

/**
 * How many soft bounces this lead's address has collected.
 *
 * `bounce.ts` escalates to a suppression at {@link SOFT_BOUNCE_LIMIT}: a mailbox
 * full once is transient, a mailbox full three sends running is not being read.
 * Counted from `email_events` rather than a column, so the history stays visible
 * on the timeline instead of collapsing into a number.
 */
export async function softBounceCount(params: {
  workspaceId: string;
  leadId: string;
  since: Date;
}): Promise<number> {
  const [row] = await db
    .select({ value: count() })
    .from(emailEvents)
    .innerJoin(
      messages,
      and(
        eq(messages.id, emailEvents.messageId),
        eq(messages.workspaceId, emailEvents.workspaceId),
      ),
    )
    .where(
      and(
        eq(emailEvents.workspaceId, params.workspaceId),
        eq(emailEvents.type, "bounce"),
        eq(messages.leadId, params.leadId),
        gte(emailEvents.occurredAt, params.since),
      ),
    );

  return row?.value ?? 0;
}

export interface InboxReply {
  id: string;
  leadId: string;
  leadName: string | null;
  leadEmail: string | null;
  leadStage: string;
  companyName: string | null;
  fromEmail: string;
  subject: string | null;
  snippet: string | null;
  bodyText: string | null;
  receivedAt: Date;
  intent: string | null;
  confidence: string | null;
  classifiedAt: Date | null;
  /** The model's own explanation, surfaced per §7 rather than hidden. */
  reasoning: string | null;
  /** True once an operator has overridden the classification. */
  corrected: boolean;
  campaignName: string | null;
}

/** How many replies `/inbox` loads. Older ones are reachable from the lead. */
export const INBOX_LIMIT = 200;

/**
 * `/inbox` — §8 Phase 7: "Unified inbox view showing replies grouped by intent,
 * with the AI's classification visible and correctable."
 *
 * One query rather than one per reply: the grouping happens in the component,
 * because the operator switches between intents constantly and a round trip per
 * tab would make the screen feel like a website instead of a console.
 *
 * `reasoning` and `corrected` are read out of the reply's own metadata, which
 * `classify.ts` writes there precisely so this list does not have to join
 * `ai_generations` for a sentence.
 */
export async function listInboxReplies(
  workspaceId: string,
  limit = INBOX_LIMIT,
): Promise<InboxReply[]> {
  const rows = await db
    .select({
      id: replies.id,
      leadId: replies.leadId,
      firstName: leads.firstName,
      lastName: leads.lastName,
      leadEmail: leads.email,
      leadStage: leads.stage,
      companyName: sql<string | null>`(
        select c.name from companies c
        where c.id = ${leads.companyId} and c.workspace_id = ${leads.workspaceId}
      )`,
      fromEmail: replies.fromEmail,
      snippet: replies.snippet,
      bodyText: replies.bodyText,
      receivedAt: replies.receivedAt,
      intent: replies.intent,
      confidence: replies.confidence,
      classifiedAt: replies.classifiedAt,
      subject: sql<string | null>`(
        select t.subject from threads t
        where t.id = ${replies.threadId} and t.workspace_id = ${replies.workspaceId}
      )`,
      reasoning: sql<string | null>`(
        select a.summary from activities a
        where a.lead_id = ${replies.leadId}
          and a.workspace_id = ${replies.workspaceId}
          and a.type = 'reply_classified'
          and a.metadata ->> 'replyId' = ${replies.id}::text
        order by a.created_at desc
        limit 1
      )`,
      corrected: sql<boolean>`exists (
        select 1 from activities a
        where a.lead_id = ${replies.leadId}
          and a.workspace_id = ${replies.workspaceId}
          and a.type = 'reply_reclassified'
          and a.metadata ->> 'replyId' = ${replies.id}::text
      )`,
      campaignName: sql<string | null>`(
        select ${campaigns.name} from ${enrollments}
        join ${campaigns} on ${campaigns.id} = ${enrollments.campaignId}
          and ${campaigns.workspaceId} = ${enrollments.workspaceId}
        where ${enrollments.leadId} = ${replies.leadId}
          and ${enrollments.workspaceId} = ${replies.workspaceId}
        order by ${enrollments.enrolledAt} desc
        limit 1
      )`,
    })
    .from(replies)
    .innerJoin(
      leads,
      and(eq(leads.id, replies.leadId), eq(leads.workspaceId, replies.workspaceId)),
    )
    .where(eq(replies.workspaceId, workspaceId))
    .orderBy(sql`${replies.receivedAt} desc`)
    .limit(limit);

  return rows.map((row) => ({
    id: row.id,
    leadId: row.leadId,
    leadName: [row.firstName, row.lastName].filter(Boolean).join(" ").trim() || null,
    leadEmail: row.leadEmail,
    leadStage: row.leadStage,
    companyName: row.companyName,
    fromEmail: row.fromEmail,
    subject: row.subject,
    snippet: row.snippet,
    bodyText: row.bodyText,
    receivedAt: row.receivedAt,
    intent: row.intent,
    confidence: row.confidence,
    classifiedAt: row.classifiedAt,
    reasoning: row.reasoning,
    corrected: row.corrected,
    campaignName: row.campaignName,
  }));
}
