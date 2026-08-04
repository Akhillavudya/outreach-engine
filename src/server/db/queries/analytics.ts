import "server-only";

import { and, eq, exists, gte, inArray, lte, ne, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import type { AnalyticsWindow, ResolvedRange } from "@/server/analytics/window";

import { db } from "../index";
import {
  campaigns,
  leadTags,
  leads,
  meetings,
  metricsRollups,
  mvMessageFacts as facts,
  tags,
} from "../schema";

/**
 * The analytics read path — `PLAN.md` §8 Phase 9.
 *
 * Every number on `/analytics` is produced here or in `./attribution.ts`, and
 * every one of them is reproduced by a query in `docs/metrics.md`. That
 * document is the phase's Definition of Done, so these functions are written to
 * be *transcribable*: no clever reuse that would make the documented SQL differ
 * from what actually runs.
 *
 * ## One source of truth (`DECISIONS.md` D44)
 *
 * Anything attributed to a sent message — sends, opens, replies, positive
 * replies, per-step and per-cohort breakdowns — is read from
 * `mv_message_facts`. Anything that is a plain row count of an entity that can
 * exist without a send — leads added, meetings booked — is counted live on its
 * own table. The rule is mechanical, which is what stops two surfaces
 * disagreeing about the same word.
 *
 * ## Two anchors, both stated on the page
 *
 * A message-derived metric is dated either by when its message went out or by
 * when the answer arrived, and both readings are legitimate:
 *
 *  - **Send-anchored** (the funnel, reply rate, step and cohort tables): "of
 *    what we sent in this range, what came back". This is the anchor for
 *    judging a *step*, because the alternative would credit a step for replies
 *    to messages it did not send in the period.
 *  - **Reply-anchored** (positive replies, meetings booked): "what landed in
 *    this range". This is the anchor for §7's headline, because "positive
 *    replies this week" means replies that arrived this week.
 *
 * The page labels each section with its anchor rather than leaving the operator
 * to guess.
 *
 * ## Tenancy
 *
 * `mv_message_facts` is one object spanning every workspace and is not a tenant
 * table, so `scopedDb` cannot cover it. **Every query below filters
 * `workspaceId`**, and every joined table is correlated on the fact row's own
 * `workspaceId` rather than on an id passed in separately — the same
 * substitute guarantee `./leads.ts` and `./generations.ts` use.
 * `tests/integration/analytics.test.ts` asserts it.
 */

/** The name the rollup job and the freshness read agree on. */
export const FACT_VIEW = "mv_message_facts";

/** Which timestamp a range applies to. See the module header. */
export type Anchor = "sent" | "replied" | "meeting";

/**
 * The segment filter: leads carrying any of the chosen tags.
 *
 * Correlated on the fact row's workspace, so a tag id from another tenant
 * matches nothing rather than widening the result.
 */
export function segmentFilter(
  tagIds: readonly string[],
  leadId: PgColumn,
  workspaceId: PgColumn,
): SQL {
  return exists(
    db
      .select({ one: sql`1` })
      .from(leadTags)
      .where(
        and(
          eq(leadTags.leadId, leadId),
          eq(leadTags.workspaceId, workspaceId),
          inArray(leadTags.tagId, [...tagIds]),
        ),
      ),
  );
}

/**
 * "This lead has been emailed by that campaign."
 *
 * How the campaign filter reaches the two live counts. Correlated on the outer
 * row's workspace, so it can only ever see facts belonging to the same tenant.
 */
function campaignTouched(
  campaignId: string,
  leadId: PgColumn,
  workspaceId: PgColumn,
): SQL {
  return exists(
    db
      .select({ one: sql`1` })
      .from(facts)
      .where(
        and(
          eq(facts.leadId, leadId),
          eq(facts.workspaceId, workspaceId),
          eq(facts.campaignId, campaignId),
        ),
      ),
  );
}

/**
 * The WHERE every fact-view query starts from: scope, campaign, segment, range.
 */
export function factWhere(
  workspaceId: string,
  window: AnalyticsWindow,
  range: ResolvedRange,
  anchor: Anchor = "sent",
): SQL | undefined {
  const clauses: (SQL | undefined)[] = [eq(facts.workspaceId, workspaceId)];

  if (window.campaign) clauses.push(eq(facts.campaignId, window.campaign));
  if (window.tag.length > 0) {
    clauses.push(segmentFilter(window.tag, facts.leadId, facts.workspaceId));
  }

  if (anchor === "sent") {
    // `sentDay` is a stored `date`, so the bounds are plain inclusive day
    // comparisons — no timezone arithmetic at query time, and the same
    // expression the documented SQL uses.
    if (range.since) clauses.push(gte(facts.sentDay, range.since));
    if (range.until) clauses.push(lte(facts.sentDay, range.until));
  } else if (anchor === "replied") {
    if (range.sinceAt) clauses.push(gte(facts.repliedAt, range.sinceAt));
    if (range.untilAt) clauses.push(lte(facts.repliedAt, range.untilAt));
  } else {
    if (range.sinceAt) clauses.push(gte(facts.meetingBookedAt, range.sinceAt));
    if (range.untilAt) clauses.push(lte(facts.meetingBookedAt, range.untilAt));
  }

  return and(...clauses.filter(Boolean));
}

export interface HeadlineMetrics {
  /** §7's first number: positive replies that *arrived* in range. */
  positiveReplies: number;
  /** Every countable reply that arrived in range, positive or not. */
  replies: number;
  /** Bookings created in range, cancellations excluded. */
  meetings: number;
  /** Sends in range. */
  sends: number;
  /** Distinct leads that received at least one send in range. */
  leadsContacted: number;
  /** Distinct leads that answered one of those sends. */
  leadsReplied: number;
  /** Leads added to the database in range. */
  leadsAdded: number;
  /** Sends in range whose campaign has open tracking switched on. */
  trackableSends: number;
  /** Of those, how many registered an open. */
  openedSends: number;
}

/**
 * §7's headline row, in the order the page shows it.
 *
 * Four statements rather than one, because they do not share an anchor or a
 * table: forcing them together would need a join with no join condition. They
 * run concurrently, so the page waits for the slowest rather than the sum.
 */
export async function headlineMetrics(
  workspaceId: string,
  window: AnalyticsWindow,
  range: ResolvedRange,
): Promise<HeadlineMetrics> {
  const [arrived, sent, added, booked] = await Promise.all([
    // Reply-anchored: what came back during the range, whenever it was sent.
    db
      .select({
        replies: sql<number>`count(*)::int`,
        positive: sql<number>`count(*) filter (where ${facts.isPositive})::int`,
      })
      .from(facts)
      .where(factWhere(workspaceId, window, range, "replied")),

    // Send-anchored: what went out during the range, and what it produced.
    db
      .select({
        sends: sql<number>`count(*)::int`,
        leadsContacted: sql<number>`count(distinct ${facts.leadId})::int`,
        leadsReplied: sql<number>`count(distinct ${facts.leadId}) filter (where ${facts.repliedAt} is not null)::int`,
        // §3.2 makes open tracking opt-in per campaign, so the denominator is
        // not "sends" — it is "sends we could even have seen an open on".
        // Reporting an open rate against every send would understate it by
        // however much of the range was untracked. See D47.
        trackableSends: sql<number>`count(*) filter (where ${campaigns.trackOpens})::int`,
        // Numerator restricted to the same trackable set as the denominator.
        // Without it a send whose campaign later switched tracking off keeps
        // its recorded open and the rate can exceed 100%, which is the kind of
        // number that makes an operator distrust the whole page.
        openedSends: sql<number>`count(*) filter (where ${facts.openedAt} is not null and ${campaigns.trackOpens})::int`,
      })
      .from(facts)
      .leftJoin(
        campaigns,
        and(
          eq(campaigns.id, facts.campaignId),
          eq(campaigns.workspaceId, facts.workspaceId),
        ),
      )
      .where(factWhere(workspaceId, window, range, "sent")),

    db
      .select({ value: sql<number>`count(*)::int` })
      .from(leads)
      .where(leadsAddedWhere(workspaceId, window, range)),

    db
      .select({ value: sql<number>`count(*)::int` })
      .from(meetings)
      .where(meetingsBookedWhere(workspaceId, window, range)),
  ]);

  return {
    positiveReplies: arrived[0]?.positive ?? 0,
    replies: arrived[0]?.replies ?? 0,
    meetings: booked[0]?.value ?? 0,
    sends: sent[0]?.sends ?? 0,
    leadsContacted: sent[0]?.leadsContacted ?? 0,
    leadsReplied: sent[0]?.leadsReplied ?? 0,
    leadsAdded: added[0]?.value ?? 0,
    trackableSends: sent[0]?.trackableSends ?? 0,
    openedSends: sent[0]?.openedSends ?? 0,
  };
}

/**
 * Leads added in range.
 *
 * Counted on `leads` rather than on the fact view because a lead that has never
 * been emailed has no row there, and "leads added" that silently excluded the
 * ones not yet contacted would be the most misleading number on the page.
 *
 * Exported so `docs/metrics.md` and the drill-through describe the same set.
 */
export function leadsAddedWhere(
  workspaceId: string,
  window: AnalyticsWindow,
  range: ResolvedRange,
): SQL | undefined {
  const clauses: (SQL | undefined)[] = [eq(leads.workspaceId, workspaceId)];

  if (range.sinceAt) clauses.push(gte(leads.createdAt, range.sinceAt));
  if (range.untilAt) clauses.push(lte(leads.createdAt, range.untilAt));
  if (window.tag.length > 0) {
    clauses.push(segmentFilter(window.tag, leads.id, leads.workspaceId));
  }
  if (window.campaign) {
    // "Leads added, of the ones this campaign has emailed." Narrowing an
    // acquisition number by a campaign is unusual but it is what the filter
    // says, and silently ignoring the filter on one tile would be worse.
    clauses.push(campaignTouched(window.campaign, leads.id, leads.workspaceId));
  }

  return and(...clauses.filter(Boolean));
}

/**
 * Meetings booked in range.
 *
 * Counted on `meetings`, for the same reason as leads: a booking can arrive
 * from a reply the operator answered by hand, or from a link shared outside any
 * campaign, and those are real meetings. The campaign filter narrows through
 * the fact view, so a filtered number is still attributed.
 *
 * Cancellations are excluded. A booking that was cancelled did happen — it is
 * visible on `/meetings` — but counting it as a result would let a page of
 * cancelled calls look like a good week.
 */
export function meetingsBookedWhere(
  workspaceId: string,
  window: AnalyticsWindow,
  range: ResolvedRange,
): SQL | undefined {
  const clauses: (SQL | undefined)[] = [
    eq(meetings.workspaceId, workspaceId),
    ne(meetings.status, "cancelled"),
  ];

  if (range.sinceAt) clauses.push(gte(meetings.createdAt, range.sinceAt));
  if (range.untilAt) clauses.push(lte(meetings.createdAt, range.untilAt));
  if (window.tag.length > 0) {
    clauses.push(segmentFilter(window.tag, meetings.leadId, meetings.workspaceId));
  }
  if (window.campaign) {
    clauses.push(campaignTouched(window.campaign, meetings.leadId, meetings.workspaceId));
  }

  return and(...clauses.filter(Boolean));
}

/** One row of the funnel, in the order it is displayed. */
export interface FunnelStage {
  key: "contacted" | "opened" | "replied" | "positive" | "meeting";
  label: string;
  leads: number;
  /** Share of the leads contacted in range. Null on the first stage itself. */
  shareOfContacted: number | null;
}

/**
 * The funnel — send-anchored, and counted in *leads* rather than messages.
 *
 * Messages would double-count: a four-step sequence sends four times to one
 * prospect, and a funnel whose first stage counts sends would report four
 * people where there is one. Every stage is `count(distinct lead_id)` for that
 * reason, which also makes each stage's drill-through a lead list of exactly
 * the size the number claims.
 */
export async function funnel(
  workspaceId: string,
  window: AnalyticsWindow,
  range: ResolvedRange,
): Promise<FunnelStage[]> {
  const rows = await db
    .select({
      contacted: sql<number>`count(distinct ${facts.leadId})::int`,
      opened: sql<number>`count(distinct ${facts.leadId}) filter (where ${facts.openedAt} is not null)::int`,
      replied: sql<number>`count(distinct ${facts.leadId}) filter (where ${facts.repliedAt} is not null)::int`,
      positive: sql<number>`count(distinct ${facts.leadId}) filter (where ${facts.isPositive})::int`,
      meeting: sql<number>`count(distinct ${facts.leadId}) filter (where ${facts.meetingId} is not null and ${facts.meetingStatus} <> 'cancelled')::int`,
    })
    .from(facts)
    .where(factWhere(workspaceId, window, range, "sent"));

  const row = rows[0] ?? {
    contacted: 0,
    opened: 0,
    replied: 0,
    positive: 0,
    meeting: 0,
  };

  const share = (value: number): number | null =>
    row.contacted === 0 ? null : value / row.contacted;

  return [
    {
      key: "contacted",
      label: "Contacted",
      leads: row.contacted,
      shareOfContacted: null,
    },
    {
      key: "opened",
      label: "Opened",
      leads: row.opened,
      shareOfContacted: share(row.opened),
    },
    {
      key: "replied",
      label: "Replied",
      leads: row.replied,
      shareOfContacted: share(row.replied),
    },
    {
      key: "positive",
      label: "Positive",
      leads: row.positive,
      shareOfContacted: share(row.positive),
    },
    {
      key: "meeting",
      label: "Meeting booked",
      leads: row.meeting,
      shareOfContacted: share(row.meeting),
    },
  ];
}

export interface RollupFreshness {
  /** Null when the view has never been populated. */
  refreshedAt: Date | null;
  durationMs: number;
  rowCount: number;
}

/**
 * How old the numbers are — the "as of" the page prints above every fact-view
 * section (D44).
 *
 * Not workspace-scoped, and cannot be: one view serves every tenant, so there
 * is one refresh. It exposes no tenant data, only a timestamp and two counters.
 */
export async function rollupFreshness(): Promise<RollupFreshness> {
  const rows = await db
    .select({
      refreshedAt: metricsRollups.refreshedAt,
      durationMs: metricsRollups.durationMs,
      rowCount: metricsRollups.rowCount,
    })
    .from(metricsRollups)
    .where(eq(metricsRollups.viewName, FACT_VIEW))
    .limit(1);

  const row = rows[0];
  return {
    refreshedAt: row?.refreshedAt ?? null,
    durationMs: row?.durationMs ?? 0,
    rowCount: row?.rowCount ?? 0,
  };
}

/** Campaigns for the filter bar — every one that has ever sent, plus the active. */
export async function campaignOptions(
  workspaceId: string,
): Promise<{ id: string; name: string; status: string }[]> {
  return db
    .select({ id: campaigns.id, name: campaigns.name, status: campaigns.status })
    .from(campaigns)
    .where(and(eq(campaigns.workspaceId, workspaceId), ne(campaigns.status, "archived")))
    .orderBy(campaigns.name);
}

/** Every tag in the workspace, for the segment picker. */
export async function segmentOptions(
  workspaceId: string,
): Promise<{ id: string; name: string; color: string }[]> {
  return db
    .select({ id: tags.id, name: tags.name, color: tags.color })
    .from(tags)
    .where(eq(tags.workspaceId, workspaceId))
    .orderBy(tags.name);
}
