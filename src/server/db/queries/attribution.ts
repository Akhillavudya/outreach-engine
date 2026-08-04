import "server-only";

import { and, asc, desc, eq, gte, isNotNull, lte, sql, type SQL } from "drizzle-orm";

import {
  toDay,
  type AnalyticsWindow,
  type ResolvedRange,
} from "@/server/analytics/window";

import { db } from "../index";
import { campaigns, mvMessageFacts as facts, sequenceSteps } from "../schema";
import { factWhere, segmentFilter } from "./analytics";

/**
 * Step and cohort attribution — `PLAN.md` §8 Phase 9's "campaign and step-level
 * breakdown showing which sequence step actually produces replies" and "weekly
 * cohort view".
 *
 * This is the phase's reason for existing. §10 defines the finished system as
 * one that "tells them on Friday exactly which sequence step produced this
 * week's meetings", and these three queries are that sentence.
 *
 * Everything here is **send-anchored**: a reply counts in the range its message
 * went out in, not the range it arrived in. That is the only anchor under which
 * a step's numbers mean anything — dating a reply by its arrival would credit
 * step 1's opener for an answer to step 3's follow-up whenever the two
 * straddled a Monday.
 *
 * Tenancy is carried by hand throughout; see `./analytics.ts`'s header.
 */

/** The aggregate columns every breakdown shares, so they cannot drift apart. */
const MEASURES = {
  sends: sql<number>`count(*)::int`,
  leads: sql<number>`count(distinct ${facts.leadId})::int`,
  opened: sql<number>`count(distinct ${facts.leadId}) filter (where ${facts.openedAt} is not null)::int`,
  replied: sql<number>`count(distinct ${facts.leadId}) filter (where ${facts.repliedAt} is not null)::int`,
  positive: sql<number>`count(distinct ${facts.leadId}) filter (where ${facts.isPositive})::int`,
  meetings: sql<number>`count(distinct ${facts.leadId}) filter (where ${facts.meetingId} is not null and ${facts.meetingStatus} <> 'cancelled')::int`,
  bounced: sql<number>`count(distinct ${facts.leadId}) filter (where ${facts.bouncedAt} is not null)::int`,
} as const;

export interface Measures {
  sends: number;
  leads: number;
  opened: number;
  replied: number;
  positive: number;
  meetings: number;
  bounced: number;
}

export interface StepRow extends Measures {
  campaignId: string | null;
  campaignName: string | null;
  /** 0-based as stored. The UI adds one — operators count steps from 1. */
  stepIndex: number | null;
  channel: string | null;
  /** The step's subject template, so a row is recognisable without opening it. */
  subject: string | null;
}

/**
 * Every sequence step that sent something in range, with what it produced.
 *
 * Ordered by campaign then step so the table reads as the sequence does. A
 * campaign with a step that has sent nothing in range simply has no row: the
 * question this table answers is "what did the sends do", and a step that sent
 * nothing has no answer rather than a zero.
 */
export async function stepBreakdown(
  workspaceId: string,
  window: AnalyticsWindow,
  range: ResolvedRange,
): Promise<StepRow[]> {
  return (
    db
      .select({
        campaignId: facts.campaignId,
        campaignName: campaigns.name,
        stepIndex: facts.stepIndex,
        channel: facts.channel,
        subject: sequenceSteps.subjectTemplate,
        ...MEASURES,
      })
      .from(facts)
      // Both joins carry the workspace equality as well as the key, so no id
      // collision across tenants could pull a foreign campaign name onto a row.
      .leftJoin(
        campaigns,
        and(
          eq(campaigns.id, facts.campaignId),
          eq(campaigns.workspaceId, facts.workspaceId),
        ),
      )
      .leftJoin(
        sequenceSteps,
        and(
          eq(sequenceSteps.id, facts.stepId),
          eq(sequenceSteps.workspaceId, facts.workspaceId),
        ),
      )
      .where(factWhere(workspaceId, window, range, "sent"))
      .groupBy(
        facts.campaignId,
        campaigns.name,
        facts.stepIndex,
        facts.channel,
        sequenceSteps.subjectTemplate,
      )
      .orderBy(asc(campaigns.name), asc(facts.stepIndex))
  );
}

export interface CampaignRow extends Measures {
  campaignId: string | null;
  campaignName: string | null;
  status: string | null;
}

/** The same measures rolled up one level, for "which campaign is working". */
export async function campaignBreakdown(
  workspaceId: string,
  window: AnalyticsWindow,
  range: ResolvedRange,
): Promise<CampaignRow[]> {
  return db
    .select({
      campaignId: facts.campaignId,
      campaignName: campaigns.name,
      status: campaigns.status,
      ...MEASURES,
    })
    .from(facts)
    .leftJoin(
      campaigns,
      and(
        eq(campaigns.id, facts.campaignId),
        eq(campaigns.workspaceId, facts.workspaceId),
      ),
    )
    .where(factWhere(workspaceId, window, range, "sent"))
    .groupBy(facts.campaignId, campaigns.name, campaigns.status)
    .orderBy(desc(sql`count(*)`));
}

export interface CohortRow extends Measures {
  /** Monday of the week these leads were first contacted, `YYYY-MM-DD` UTC. */
  cohortWeek: string;
  /** Leads whose *first ever* send fell in this week — the cohort's size. */
  cohortSize: number;
}

/**
 * How many weeks of cohorts the table shows.
 *
 * Twelve because the thing a cohort view is for is noticing that the reply rate
 * has been sliding for a month, and a table that only ever showed the current
 * filter's range would show one row whenever the operator was looking at this
 * week — which is the default. So this deliberately ignores the range's start
 * and reads back twelve weeks from its end; the page says so above the table.
 */
export const COHORT_WEEKS = 12;

/**
 * Weekly cohorts — leads grouped by the week they were *first* contacted, and
 * what became of them since.
 *
 * The distinction that makes this different from the step table: a lead stays
 * in the cohort of its first send forever, so a reply to a follow-up sent three
 * weeks later still counts for the week the conversation started. That is what
 * makes "our reply rate is falling" visible — the alternative smears each
 * cohort's results across the weeks its follow-ups happened to land in.
 */
export async function weeklyCohorts(
  workspaceId: string,
  window: AnalyticsWindow,
  range: ResolvedRange,
  now: Date,
): Promise<CohortRow[]> {
  // The window's campaign and segment filters still apply; only its *start*
  // date is replaced, for the reason on COHORT_WEEKS above.
  const end = range.until ?? toDay(now);
  const start = toDay(
    new Date(new Date(`${end}T00:00:00Z`).getTime() - COHORT_WEEKS * 7 * 86_400_000),
  );

  const clauses: (SQL | undefined)[] = [
    eq(facts.workspaceId, workspaceId),
    gte(facts.cohortWeek, start),
    lte(facts.cohortWeek, end),
  ];

  if (window.campaign) clauses.push(eq(facts.campaignId, window.campaign));
  if (window.tag.length > 0) {
    clauses.push(segmentFilter(window.tag, facts.leadId, facts.workspaceId));
  }

  const rows = await db
    .select({
      cohortWeek: facts.cohortWeek,
      cohortSize: sql<number>`count(*) filter (where ${facts.isFirstSend})::int`,
      ...MEASURES,
    })
    .from(facts)
    .where(and(...clauses.filter(Boolean)))
    .groupBy(facts.cohortWeek)
    .orderBy(desc(facts.cohortWeek));

  return rows;
}

/**
 * Whether the view holds anything at all for this workspace.
 *
 * The page needs to tell "you have not sent anything yet" apart from "the
 * rollup has not run since you sent". Both render as zeros, and only one of
 * them is the operator's problem to fix.
 */
export async function hasFacts(workspaceId: string): Promise<boolean> {
  const rows = await db
    .select({ one: sql<number>`1` })
    .from(facts)
    .where(and(eq(facts.workspaceId, workspaceId), isNotNull(facts.messageId)))
    .limit(1);
  return rows.length > 0;
}
