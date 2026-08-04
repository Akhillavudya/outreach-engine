import "server-only";

import { and, asc, desc, eq, isNotNull, isNull, lte, sql } from "drizzle-orm";

import { db } from "../index";
import {
  campaigns,
  companies,
  enrollments,
  leads,
  mailboxes,
  messages,
  sequenceSteps,
  tasks,
} from "../schema";

/**
 * Reads and claims for Phase 6 — `PLAN.md` §2 permits raw SQL "in clearly named
 * repository functions under `src/server/db/queries/`", and everything here is
 * either a join or a conditional update that `scopedDb` cannot express.
 *
 * Tenancy is carried by hand, as in the sibling files: **every statement filters
 * a `workspaceId`**, and every join is additionally constrained on the joined
 * table's own `workspaceId`, so a guessed id cannot pull a row in from another
 * tenant.
 *
 * {@link dueEnrollments} is the one exception and is the same exception
 * `mailboxesDueForRefresh` makes: a cron serves every tenant. It returns ids
 * only, and every write the tick then performs goes through
 * `scopedDb(workspaceId)` built from the id returned here.
 *
 * **Nothing in this file uses SQL `now()`.** The instant is always a parameter.
 * §8 Phase 6's Definition of Done requires a sequence to run end to end against
 * a simulated clock, and a single `now()` anywhere in the scheduling path makes
 * that impossible.
 */

export interface EnrollmentRef {
  id: string;
  workspaceId: string;
}

/**
 * Enrollments the tick should look at, oldest due first.
 *
 * The campaign's status is filtered *in the join* rather than by clearing
 * `nextRunAt` when a campaign pauses. That is what makes pause and resume
 * lossless: a paused campaign's enrollments keep their due times, disappear
 * from this query, and reappear exactly where they were when it resumes.
 *
 * Served by `enrollments_due_idx` on `(status, next_run_at)`.
 */
export function dueEnrollments(now: Date, limit = 500): Promise<EnrollmentRef[]> {
  return db
    .select({ id: enrollments.id, workspaceId: enrollments.workspaceId })
    .from(enrollments)
    .innerJoin(
      campaigns,
      and(
        eq(campaigns.id, enrollments.campaignId),
        eq(campaigns.workspaceId, enrollments.workspaceId),
      ),
    )
    .where(
      and(
        eq(enrollments.status, "active"),
        isNotNull(enrollments.nextRunAt),
        lte(enrollments.nextRunAt, now),
        eq(campaigns.status, "active"),
      ),
    )
    .orderBy(asc(enrollments.nextRunAt))
    .limit(limit);
}

/**
 * Takes a lease on an enrollment by pushing its `nextRunAt` into the future.
 *
 * The same shape as `claimMessageForSend`: the update *is* the claim. Two ticks
 * racing on one row serialise on the row lock, and under READ COMMITTED the
 * loser re-evaluates its `WHERE` against the winner's committed row, finds
 * `next_run_at` beyond `now`, and matches nothing.
 *
 * `nextRunAt` therefore does double duty — due time and lease — which is why
 * there is no separate lock column and no risk of the two disagreeing.
 *
 * @returns The enrollment id when this caller won, `null` otherwise.
 */
export async function claimEnrollment(params: {
  workspaceId: string;
  enrollmentId: string;
  now: Date;
  leaseUntil: Date;
}): Promise<string | null> {
  const claimed = await db
    .update(enrollments)
    .set({ nextRunAt: params.leaseUntil, updatedAt: params.now })
    .where(
      and(
        eq(enrollments.id, params.enrollmentId),
        eq(enrollments.workspaceId, params.workspaceId),
        eq(enrollments.status, "active"),
        isNotNull(enrollments.nextRunAt),
        lte(enrollments.nextRunAt, params.now),
      ),
    )
    .returning({ id: enrollments.id });

  return claimed[0]?.id ?? null;
}

/* -------------------------------------------------------------------------
 * Reads for the UI
 * ---------------------------------------------------------------------- */

export interface CampaignSummary {
  id: string;
  name: string;
  status: "draft" | "active" | "paused" | "archived";
  mailboxId: string | null;
  mailboxEmail: string | null;
  requireApproval: boolean;
  stopOnReply: boolean;
  trackOpens: boolean;
  stepCount: number;
  activeCount: number;
  pausedCount: number;
  completedCount: number;
  stoppedCount: number;
  sentCount: number;
  updatedAt: Date;
}

/**
 * The campaigns table — §7's density rules mean every column here is a number
 * the operator would otherwise have to open the campaign to find.
 *
 * The counts are correlated subqueries rather than joins with `group by`:
 * joining steps *and* enrollments *and* messages in one query multiplies the
 * rows and silently inflates every count.
 */
export function listCampaigns(workspaceId: string): Promise<CampaignSummary[]> {
  const enrollmentsWhere = sql`${enrollments.campaignId} = ${campaigns.id} and ${enrollments.workspaceId} = ${workspaceId}`;

  return db
    .select({
      id: campaigns.id,
      name: campaigns.name,
      status: campaigns.status,
      mailboxId: campaigns.mailboxId,
      mailboxEmail: mailboxes.email,
      requireApproval: campaigns.requireApproval,
      stopOnReply: campaigns.stopOnReply,
      trackOpens: campaigns.trackOpens,
      stepCount: sql<number>`(select count(*) from ${sequenceSteps} where ${sequenceSteps.campaignId} = ${campaigns.id} and ${sequenceSteps.workspaceId} = ${workspaceId})::int`,
      activeCount: sql<number>`(select count(*) from ${enrollments} where ${enrollmentsWhere} and ${enrollments.status} = 'active')::int`,
      pausedCount: sql<number>`(select count(*) from ${enrollments} where ${enrollmentsWhere} and ${enrollments.status} = 'paused')::int`,
      completedCount: sql<number>`(select count(*) from ${enrollments} where ${enrollmentsWhere} and ${enrollments.status} = 'completed')::int`,
      stoppedCount: sql<number>`(select count(*) from ${enrollments} where ${enrollmentsWhere} and ${enrollments.status} in ('stopped_replied', 'stopped_bounced', 'stopped_unsubscribed', 'stopped_manual'))::int`,
      sentCount: sql<number>`(select count(*) from ${messages} join ${enrollments} on ${enrollments.id} = ${messages.enrollmentId} where ${enrollmentsWhere} and ${messages.status} = 'sent')::int`,
      updatedAt: campaigns.updatedAt,
    })
    .from(campaigns)
    .leftJoin(
      mailboxes,
      and(
        eq(mailboxes.id, campaigns.mailboxId),
        eq(mailboxes.workspaceId, campaigns.workspaceId),
      ),
    )
    .where(eq(campaigns.workspaceId, workspaceId))
    .orderBy(desc(campaigns.updatedAt));
}

export interface PendingApproval {
  messageId: string;
  subject: string | null;
  bodyText: string | null;
  createdAt: Date;
  scheduledAt: Date | null;
  aiGenerationId: string | null;
  leadId: string;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  companyName: string | null;
  campaignId: string | null;
  campaignName: string | null;
  stepIndex: number | null;
  stepCount: number;
  updatedAt: Date;
}

/**
 * Sequence steps waiting for the operator's approval — the `/drafts` page's
 * second tab.
 *
 * Email only. Manual-assist drafts are never sendable by the system, so they
 * belong on `/tasks` with a copy button rather than in a queue whose primary
 * action is "approve and send". The `/drafts` empty state says so, because a
 * draft that exists but appears nowhere is worse than one that does not exist.
 */
export function listPendingApprovals(
  workspaceId: string,
  limit = 200,
): Promise<PendingApproval[]> {
  return db
    .select({
      messageId: messages.id,
      subject: messages.subject,
      bodyText: messages.bodyText,
      createdAt: messages.createdAt,
      scheduledAt: messages.scheduledAt,
      aiGenerationId: messages.aiGenerationId,
      leadId: messages.leadId,
      firstName: leads.firstName,
      lastName: leads.lastName,
      email: leads.email,
      companyName: companies.name,
      campaignId: enrollments.campaignId,
      campaignName: campaigns.name,
      stepIndex: sequenceSteps.stepIndex,
      stepCount: sql<number>`(select count(*) from ${sequenceSteps} where ${sequenceSteps.campaignId} = ${enrollments.campaignId} and ${sequenceSteps.workspaceId} = ${workspaceId})::int`,
      updatedAt: messages.updatedAt,
    })
    .from(messages)
    .innerJoin(
      leads,
      and(eq(leads.id, messages.leadId), eq(leads.workspaceId, workspaceId)),
    )
    .leftJoin(
      companies,
      and(eq(companies.id, leads.companyId), eq(companies.workspaceId, workspaceId)),
    )
    .innerJoin(
      enrollments,
      and(
        eq(enrollments.id, messages.enrollmentId),
        eq(enrollments.workspaceId, workspaceId),
      ),
    )
    .leftJoin(
      campaigns,
      and(
        eq(campaigns.id, enrollments.campaignId),
        eq(campaigns.workspaceId, workspaceId),
      ),
    )
    .leftJoin(
      sequenceSteps,
      and(
        eq(sequenceSteps.id, messages.stepId),
        eq(sequenceSteps.workspaceId, workspaceId),
      ),
    )
    .where(
      and(
        eq(messages.workspaceId, workspaceId),
        eq(messages.status, "draft"),
        eq(messages.direction, "outbound"),
        eq(messages.channel, "email"),
      ),
    )
    .orderBy(asc(messages.createdAt))
    .limit(limit);
}

export interface OpenTask {
  taskId: string;
  type: string;
  title: string;
  dueAt: Date | null;
  createdAt: Date;
  leadId: string | null;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  linkedinUrl: string | null;
  phone: string | null;
  companyName: string | null;
  messageId: string | null;
  channel: "email" | "linkedin_manual" | "whatsapp_manual" | null;
  subject: string | null;
  bodyText: string | null;
  messageStatus: "draft" | "queued" | "scheduled" | "sent" | "failed" | "skipped" | null;
  campaignId: string | null;
  campaignName: string | null;
  stepIndex: number | null;
}

/**
 * The operator's queue — everything not yet done, soonest first.
 *
 * Joins the message because `/tasks` has to show *this step's* body next to a
 * copy button. That is exactly why `tasks.messageId` exists (migration 0005):
 * with only `leadId` this page would have to guess which of a lead's messages
 * the task meant.
 */
export function listOpenTasks(workspaceId: string, limit = 200): Promise<OpenTask[]> {
  return (
    db
      .select({
        taskId: tasks.id,
        type: tasks.type,
        title: tasks.title,
        dueAt: tasks.dueAt,
        createdAt: tasks.createdAt,
        leadId: tasks.leadId,
        firstName: leads.firstName,
        lastName: leads.lastName,
        email: leads.email,
        linkedinUrl: leads.linkedinUrl,
        phone: leads.phone,
        companyName: companies.name,
        messageId: tasks.messageId,
        channel: messages.channel,
        subject: messages.subject,
        bodyText: messages.bodyText,
        messageStatus: messages.status,
        campaignId: enrollments.campaignId,
        campaignName: campaigns.name,
        stepIndex: sequenceSteps.stepIndex,
      })
      .from(tasks)
      .leftJoin(
        leads,
        and(eq(leads.id, tasks.leadId), eq(leads.workspaceId, workspaceId)),
      )
      .leftJoin(
        companies,
        and(eq(companies.id, leads.companyId), eq(companies.workspaceId, workspaceId)),
      )
      .leftJoin(
        messages,
        and(eq(messages.id, tasks.messageId), eq(messages.workspaceId, workspaceId)),
      )
      .leftJoin(
        enrollments,
        and(
          eq(enrollments.id, messages.enrollmentId),
          eq(enrollments.workspaceId, workspaceId),
        ),
      )
      .leftJoin(
        campaigns,
        and(
          eq(campaigns.id, enrollments.campaignId),
          eq(campaigns.workspaceId, workspaceId),
        ),
      )
      .leftJoin(
        sequenceSteps,
        and(
          eq(sequenceSteps.id, messages.stepId),
          eq(sequenceSteps.workspaceId, workspaceId),
        ),
      )
      .where(and(eq(tasks.workspaceId, workspaceId), isNull(tasks.completedAt)))
      // Undated tasks last: a task with a due date is one the system decided was
      // time-sensitive, and it should not be buried under one the operator jotted.
      .orderBy(sql`${tasks.dueAt} asc nulls last`, asc(tasks.createdAt))
      .limit(limit)
  );
}

export interface EnrolledLead {
  enrollmentId: string;
  status:
    | "active"
    | "paused"
    | "completed"
    | "stopped_replied"
    | "stopped_bounced"
    | "stopped_unsubscribed"
    | "stopped_manual";
  currentStep: number;
  nextRunAt: Date | null;
  enrolledAt: Date;
  leadId: string;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  companyName: string | null;
  stage: string;
}

/** One campaign's enrolled leads, newest first — the campaign page's third panel. */
export function campaignEnrollments(
  workspaceId: string,
  campaignId: string,
  options: { limit?: number; offset?: number } = {},
): Promise<EnrolledLead[]> {
  return db
    .select({
      enrollmentId: enrollments.id,
      status: enrollments.status,
      currentStep: enrollments.currentStep,
      nextRunAt: enrollments.nextRunAt,
      enrolledAt: enrollments.enrolledAt,
      leadId: leads.id,
      firstName: leads.firstName,
      lastName: leads.lastName,
      email: leads.email,
      companyName: companies.name,
      stage: leads.stage,
    })
    .from(enrollments)
    .innerJoin(
      leads,
      and(eq(leads.id, enrollments.leadId), eq(leads.workspaceId, workspaceId)),
    )
    .leftJoin(
      companies,
      and(eq(companies.id, leads.companyId), eq(companies.workspaceId, workspaceId)),
    )
    .where(
      and(
        eq(enrollments.workspaceId, workspaceId),
        eq(enrollments.campaignId, campaignId),
      ),
    )
    .orderBy(desc(enrollments.enrolledAt))
    .limit(options.limit ?? 100)
    .offset(options.offset ?? 0);
}

/** How many leads a campaign has, for the paged list's footer. */
export async function campaignEnrollmentCount(
  workspaceId: string,
  campaignId: string,
): Promise<number> {
  const [row] = await db
    .select({ value: sql<number>`count(*)::int` })
    .from(enrollments)
    .where(
      and(
        eq(enrollments.workspaceId, workspaceId),
        eq(enrollments.campaignId, campaignId),
      ),
    );

  return row?.value ?? 0;
}

export interface LeadEnrollment {
  enrollmentId: string;
  status:
    | "active"
    | "paused"
    | "completed"
    | "stopped_replied"
    | "stopped_bounced"
    | "stopped_unsubscribed"
    | "stopped_manual";
  currentStep: number;
  nextRunAt: Date | null;
  enrolledAt: Date;
  completedAt: Date | null;
  campaignId: string;
  campaignName: string;
  campaignStatus: "draft" | "active" | "paused" | "archived";
  stepCount: number;
}

/** The Sequences section of the lead drawer. */
export function leadEnrollments(
  workspaceId: string,
  leadId: string,
): Promise<LeadEnrollment[]> {
  return db
    .select({
      enrollmentId: enrollments.id,
      status: enrollments.status,
      currentStep: enrollments.currentStep,
      nextRunAt: enrollments.nextRunAt,
      enrolledAt: enrollments.enrolledAt,
      completedAt: enrollments.completedAt,
      campaignId: campaigns.id,
      campaignName: campaigns.name,
      campaignStatus: campaigns.status,
      stepCount: sql<number>`(select count(*) from ${sequenceSteps} where ${sequenceSteps.campaignId} = ${campaigns.id} and ${sequenceSteps.workspaceId} = ${workspaceId})::int`,
    })
    .from(enrollments)
    .innerJoin(
      campaigns,
      and(
        eq(campaigns.id, enrollments.campaignId),
        eq(campaigns.workspaceId, workspaceId),
      ),
    )
    .where(and(eq(enrollments.workspaceId, workspaceId), eq(enrollments.leadId, leadId)))
    .orderBy(desc(enrollments.enrolledAt));
}
