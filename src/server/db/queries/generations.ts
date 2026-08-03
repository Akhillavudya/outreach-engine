import "server-only";

import { and, desc, eq, isNotNull, sql } from "drizzle-orm";

import { db } from "../index";
import { aiGenerations, aiPrompts, companies, leads } from "../schema";

/**
 * Reads for Phase 4's three surfaces: the review queue, the playground's lead
 * picker, and the cost dashboard.
 *
 * These are joins, which is why they live here rather than going through
 * `scopedDb` — that layer addresses one table at a time. The tenancy rule is
 * unchanged and is carried by hand: **every query below filters
 * `aiGenerations.workspaceId`**, and the joins to `leads` and `companies` are
 * additionally constrained on their own `workspaceId`, so a row from another
 * tenant cannot enter through a join even if an id were guessed. This mirrors
 * `./timeline.ts`.
 */

export interface DraftRow {
  generationId: string;
  createdAt: Date;
  leadId: string;
  firstName: string | null;
  lastName: string | null;
  title: string | null;
  companyName: string | null;
  email: string | null;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: string;
  accepted: boolean | null;
  edited: boolean | null;
  editDistance: number | null;
  output: unknown;
  promptName: string | null;
  promptVersion: number | null;
}

/**
 * The review queue — newest first.
 *
 * Deliberately *not* filtered to unreviewed rows. §7 wants the operator to be
 * able to see what they approved as well as what is waiting, and a queue that
 * empties itself on accept gives them no way back to a draft they just sent.
 * The UI filters; the query returns the history.
 */
export async function listDrafts(
  workspaceId: string,
  options: { limit?: number; onlyPending?: boolean } = {},
): Promise<DraftRow[]> {
  const conditions = [eq(aiGenerations.workspaceId, workspaceId)];
  if (options.onlyPending) conditions.push(sql`${aiGenerations.accepted} is null`);

  const rows = await db
    .select({
      generationId: aiGenerations.id,
      createdAt: aiGenerations.createdAt,
      leadId: aiGenerations.leadId,
      firstName: leads.firstName,
      lastName: leads.lastName,
      title: leads.title,
      companyName: companies.name,
      email: leads.email,
      model: aiGenerations.model,
      inputTokens: aiGenerations.inputTokens,
      outputTokens: aiGenerations.outputTokens,
      costUsd: aiGenerations.costUsd,
      accepted: aiGenerations.accepted,
      edited: aiGenerations.edited,
      editDistance: aiGenerations.editDistance,
      output: aiGenerations.output,
      promptName: aiPrompts.name,
      promptVersion: aiPrompts.version,
    })
    .from(aiGenerations)
    .innerJoin(
      leads,
      and(eq(leads.id, aiGenerations.leadId), eq(leads.workspaceId, workspaceId)),
    )
    .leftJoin(
      companies,
      and(eq(companies.id, leads.companyId), eq(companies.workspaceId, workspaceId)),
    )
    .leftJoin(
      aiPrompts,
      and(
        eq(aiPrompts.id, aiGenerations.promptId),
        eq(aiPrompts.workspaceId, workspaceId),
      ),
    )
    .where(and(...conditions))
    .orderBy(desc(aiGenerations.createdAt))
    .limit(options.limit ?? 200);

  return rows.map((row) => ({
    ...row,
    // The inner join guarantees a lead, but the column is nullable in the
    // schema (a generation may outlive nothing — `leadId` is `set null` on
    // delete), so the type has to be narrowed rather than asserted.
    leadId: row.leadId ?? "",
  }));
}

export interface CostByDay {
  day: string;
  generations: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: string;
}

/**
 * Spend and volume per day.
 *
 * Tokens come first in the return type for the same reason they come first in
 * the UI: on the free tier every `costUsd` is `0.000000`, and a dashboard that
 * led with money would look broken (`docs/FREE_TIER.md`). Tokens are the number
 * that actually moves while the operator is pre-revenue.
 */
export function costByDay(workspaceId: string, days = 30): Promise<CostByDay[]> {
  return db
    .select({
      day: sql<string>`to_char(date_trunc('day', ${aiGenerations.createdAt}), 'YYYY-MM-DD')`,
      generations: sql<number>`count(*)::int`,
      inputTokens: sql<number>`coalesce(sum(${aiGenerations.inputTokens}), 0)::int`,
      outputTokens: sql<number>`coalesce(sum(${aiGenerations.outputTokens}), 0)::int`,
      costUsd: sql<string>`coalesce(sum(${aiGenerations.costUsd}), 0)::text`,
    })
    .from(aiGenerations)
    .where(
      and(
        eq(aiGenerations.workspaceId, workspaceId),
        sql`${aiGenerations.createdAt} >= now() - make_interval(days => ${days})`,
      ),
    )
    .groupBy(sql`date_trunc('day', ${aiGenerations.createdAt})`)
    .orderBy(sql`date_trunc('day', ${aiGenerations.createdAt}) desc`);
}

export interface CostByModel {
  model: string;
  generations: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: string;
}

export function costByModel(workspaceId: string): Promise<CostByModel[]> {
  return db
    .select({
      model: aiGenerations.model,
      generations: sql<number>`count(*)::int`,
      inputTokens: sql<number>`coalesce(sum(${aiGenerations.inputTokens}), 0)::int`,
      outputTokens: sql<number>`coalesce(sum(${aiGenerations.outputTokens}), 0)::int`,
      costUsd: sql<string>`coalesce(sum(${aiGenerations.costUsd}), 0)::text`,
    })
    .from(aiGenerations)
    .where(eq(aiGenerations.workspaceId, workspaceId))
    .groupBy(aiGenerations.model)
    .orderBy(desc(sql`sum(${aiGenerations.costUsd})`));
}

export interface PromptQuality {
  promptId: string;
  name: string;
  version: number;
  active: boolean;
  generations: number;
  accepted: number;
  edited: number;
  /** Mean edit distance over drafts the operator actually touched. */
  avgEditDistance: number | null;
}

/**
 * Per-version quality — §6: "edit distance over time is the signal for whether
 * the prompt needs a new version."
 *
 * The average is taken over *edited* drafts only. Including untouched ones
 * would divide by a denominator that grows every time the prompt works, which
 * would make a prompt look better precisely as it started failing on the drafts
 * that did get rewritten.
 */
export function promptQuality(workspaceId: string): Promise<PromptQuality[]> {
  return db
    .select({
      promptId: aiPrompts.id,
      name: aiPrompts.name,
      version: aiPrompts.version,
      active: aiPrompts.active,
      generations: sql<number>`count(${aiGenerations.id})::int`,
      accepted: sql<number>`count(*) filter (where ${aiGenerations.accepted} is true)::int`,
      edited: sql<number>`count(*) filter (where ${aiGenerations.edited} is true)::int`,
      avgEditDistance: sql<
        number | null
      >`avg(${aiGenerations.editDistance}) filter (where ${aiGenerations.edited} is true)`,
    })
    .from(aiPrompts)
    .leftJoin(
      aiGenerations,
      and(
        eq(aiGenerations.promptId, aiPrompts.id),
        eq(aiGenerations.workspaceId, workspaceId),
      ),
    )
    .where(eq(aiPrompts.workspaceId, workspaceId))
    .groupBy(aiPrompts.id, aiPrompts.name, aiPrompts.version, aiPrompts.active)
    .orderBy(aiPrompts.name, desc(aiPrompts.version));
}

export interface WorkspaceTotals {
  generations: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: string;
  models: number;
}

export async function costTotals(workspaceId: string): Promise<WorkspaceTotals> {
  const [row] = await db
    .select({
      generations: sql<number>`count(*)::int`,
      inputTokens: sql<number>`coalesce(sum(${aiGenerations.inputTokens}), 0)::int`,
      outputTokens: sql<number>`coalesce(sum(${aiGenerations.outputTokens}), 0)::int`,
      costUsd: sql<string>`coalesce(sum(${aiGenerations.costUsd}), 0)::text`,
      models: sql<number>`count(distinct ${aiGenerations.model})::int`,
    })
    .from(aiGenerations)
    .where(eq(aiGenerations.workspaceId, workspaceId));

  return (
    row ?? { generations: 0, inputTokens: 0, outputTokens: 0, costUsd: "0", models: 0 }
  );
}

export interface PlaygroundLead {
  id: string;
  name: string;
  title: string | null;
  companyName: string | null;
}

/**
 * Leads worth testing a prompt against.
 *
 * Ordered by how much the brief has to work with, so the picker's default is a
 * lead that will actually exercise the prompt rather than one that trips the
 * gate before the model is called.
 */
export function playgroundLeads(
  workspaceId: string,
  limit = 50,
): Promise<PlaygroundLead[]> {
  return db
    .select({
      id: leads.id,
      name: sql<string>`trim(coalesce(${leads.firstName}, '') || ' ' || coalesce(${leads.lastName}, ''))`,
      title: leads.title,
      companyName: companies.name,
    })
    .from(leads)
    .leftJoin(
      companies,
      and(eq(companies.id, leads.companyId), eq(companies.workspaceId, workspaceId)),
    )
    .where(and(eq(leads.workspaceId, workspaceId), isNotNull(leads.title)))
    .orderBy(
      desc(
        sql`(${companies.keywords} is not null)::int + (${companies.description} is not null)::int + (${companies.foundedYear} is not null)::int + (${leads.headline} is not null)::int + (${leads.notes} is not null)::int`,
      ),
      desc(leads.createdAt),
    )
    .limit(limit);
}
