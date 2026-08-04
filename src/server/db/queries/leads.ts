import "server-only";

import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import type { LeadQuery, SortKey } from "@/server/leads/filters";

import { db } from "../index";
import {
  activities,
  companies,
  leadTags,
  leads,
  mvMessageFacts as facts,
  tags,
  users,
} from "../schema";

/**
 * The lead grid's read path — `PLAN.md` §8 Phase 3.
 *
 * **Why this lives under `src/server/db/` rather than in `src/server/leads/`.**
 * `ScopedRepository` addresses one table at a time, which is the right shape
 * for almost everything and the wrong shape for a grid: a row needs its
 * company's name, its tags, and when it was last touched, and the operator can
 * sort and filter on all three. Expressing that means joins, correlated
 * subqueries and aggregates — which need the table objects, which the
 * `no-restricted-imports` rule keeps inside this directory. The rule's own
 * message says where such code goes, and this is that place.
 *
 * **What replaces the scope guarantee here.** `scopedDb` supplies
 * `workspace_id = $scope` so a caller cannot forget it. That protection does
 * not extend to hand-written SQL, so this module substitutes a narrower one:
 * every table it touches is reachable only through {@link scopeOf}, and every
 * joined table is correlated on the *outer row's* `workspace_id` rather than on
 * a workspace id passed in separately. A join can therefore only ever see rows
 * belonging to the lead it hangs off, and the lead is scoped once, at the top.
 * `tests/integration/lead-query.test.ts` asserts this across every filter.
 */

/** `workspace_id = $id` for a table that has one. The only way this file filters. */
function scopeOf(table: { workspaceId: PgColumn }, id: string): SQL {
  return eq(table.workspaceId, id);
}

export interface LeadTagChip {
  id: string;
  name: string;
  color: string;
}

export interface LeadRow {
  id: string;
  firstName: string | null;
  lastName: string | null;
  title: string | null;
  email: string | null;
  emailStatus: string;
  linkedinUrl: string | null;
  stage: string;
  score: number;
  source: string;
  doNotContact: boolean;
  city: string | null;
  country: string | null;
  createdAt: Date;
  updatedAt: Date;
  companyId: string | null;
  companyName: string | null;
  companyDomain: string | null;
  ownerId: string | null;
  ownerName: string | null;
  tags: LeadTagChip[];
  /** Newest `activities` row for this lead. §7's "last interaction" column. */
  lastActivityAt: Date | null;
  lastActivitySummary: string | null;
}

export interface LeadPage {
  rows: LeadRow[];
  total: number;
  /** Server time in milliseconds, for the Phase 3 Definition of Done. */
  elapsedMs: number;
}

/**
 * Builds the WHERE clause for a query.
 *
 * @param omit A filter to leave out, so facet counts can be computed "as if
 *   this filter were not applied" — which is what makes a stage tab show how
 *   many rows it *would* reveal rather than how many are already showing.
 */
function buildWhere(
  workspaceId: string,
  query: LeadQuery,
  omit?: "stage",
): SQL | undefined {
  const clauses: (SQL | undefined)[] = [scopeOf(leads, workspaceId)];

  if (query.q) {
    // `%term%` because the operator searches for a fragment they remember —
    // half a surname, a domain. Anchoring at the start would make the search
    // useless for exactly the case it exists to serve.
    const term = `%${query.q.replace(/[%_\\]/g, (ch) => `\\${ch}`)}%`;
    clauses.push(
      or(
        ilike(leads.firstName, term),
        ilike(leads.lastName, term),
        sql`(coalesce(${leads.firstName}, '') || ' ' || coalesce(${leads.lastName}, '')) ilike ${term}`,
        sql`${leads.email}::text ilike ${term}`,
        ilike(leads.title, term),
        exists(
          db
            .select({ one: sql`1` })
            .from(companies)
            .where(
              and(
                eq(companies.id, leads.companyId),
                // Correlated on the outer row, not on a passed-in id: the join
                // cannot reach a company in another workspace even if this
                // function were called with the wrong one.
                eq(companies.workspaceId, leads.workspaceId),
                or(
                  ilike(companies.name, term),
                  sql`${companies.domain}::text ilike ${term}`,
                ),
              ),
            ),
        ),
      ),
    );
  }

  if (omit !== "stage" && query.stage.length > 0) {
    clauses.push(inArray(leads.stage, query.stage));
  }
  if (query.status.length > 0) clauses.push(inArray(leads.emailStatus, query.status));
  if (query.source.length > 0) clauses.push(inArray(leads.source, query.source));

  if (query.tag.length > 0) {
    clauses.push(
      exists(
        db
          .select({ one: sql`1` })
          .from(leadTags)
          .where(
            and(
              eq(leadTags.leadId, leads.id),
              eq(leadTags.workspaceId, leads.workspaceId),
              inArray(leadTags.tagId, query.tag),
            ),
          ),
      ),
    );
  }

  if (query.untagged) {
    clauses.push(
      sql`not exists (select 1 from ${leadTags} where ${leadTags.leadId} = ${leads.id} and ${leadTags.workspaceId} = ${leads.workspaceId})`,
    );
  }

  if (query.owner === "none") clauses.push(isNull(leads.ownerId));
  else if (query.owner) clauses.push(eq(leads.ownerId, query.owner));

  if (query.companyId) clauses.push(eq(leads.companyId, query.companyId));
  if (query.dnc !== null) clauses.push(eq(leads.doNotContact, query.dnc));
  if (query.hasEmail === true) clauses.push(isNotNull(leads.email));
  if (query.hasEmail === false) clauses.push(isNull(leads.email));

  // Dates are calendar days in UTC and the bounds are inclusive, so `until`
  // has to reach the end of its day — `<= 2026-08-03` must include a lead
  // created at 14:00 that day, which `<= 2026-08-03T00:00Z` would exclude.
  if (query.since)
    clauses.push(gte(leads.createdAt, new Date(`${query.since}T00:00:00Z`)));
  if (query.until)
    clauses.push(lte(leads.createdAt, new Date(`${query.until}T23:59:59.999Z`)));

  const drill = drillFilter(query);
  if (drill) clauses.push(drill);

  return and(...clauses.filter(Boolean));
}

/**
 * Phase 9's drill-through — §8: "Every number drills through to its lead list."
 *
 * One `EXISTS` against `mv_message_facts`, correlated on the outer lead row's
 * own `workspaceId`. That correlation is the tenancy guarantee: the subquery
 * can only ever see facts belonging to the lead it hangs off, and the lead is
 * scoped once at the top of {@link buildWhere}. It is also why the fact view
 * needs no scope parameter of its own here.
 *
 * **Why the same view the number came from.** The alternative — recomputing
 * "replied to step 3" from `messages` and `replies` — would be a second
 * implementation of the attribution rule in `DECISIONS.md` D45, and the first
 * time the two drifted the operator would click a number saying 9 and land on
 * a list of 7 with no way to tell which was lying.
 *
 * Returns undefined when no drill parameter is set, which is every ordinary
 * visit to `/leads`.
 */
function drillFilter(query: LeadQuery): SQL | undefined {
  const engaged =
    query.metric !== null || query.campaign !== null || query.step !== null;
  if (!engaged) return undefined;

  const conditions: (SQL | undefined)[] = [
    eq(facts.leadId, leads.id),
    eq(facts.workspaceId, leads.workspaceId),
  ];

  if (query.campaign) conditions.push(eq(facts.campaignId, query.campaign));
  if (query.step !== null) conditions.push(eq(facts.stepIndex, query.step));

  // `contacted` is the default because a campaign or step on its own means
  // "leads this reached", and that is what the number beside it counted.
  switch (query.metric ?? "contacted") {
    case "contacted":
      break;
    case "opened":
      conditions.push(isNotNull(facts.openedAt));
      break;
    case "replied":
      conditions.push(isNotNull(facts.repliedAt));
      break;
    case "positive":
      conditions.push(eq(facts.isPositive, true));
      break;
    case "meeting":
      conditions.push(isNotNull(facts.meetingId));
      conditions.push(ne(facts.meetingStatus, "cancelled"));
      break;
    case "bounced":
      conditions.push(isNotNull(facts.bouncedAt));
      break;
  }

  if (query.by === "replied") {
    // Reply-anchored: the bounds describe when the answer landed. The tiles on
    // `/analytics` that count arrivals link this way.
    if (query.from)
      conditions.push(gte(facts.repliedAt, new Date(`${query.from}T00:00:00Z`)));
    if (query.to)
      conditions.push(lte(facts.repliedAt, new Date(`${query.to}T23:59:59.999Z`)));
  } else {
    // Send-anchored, against the stored `date` column — no timezone arithmetic,
    // and the same comparison the step and cohort tables make.
    if (query.from) conditions.push(gte(facts.sentDay, query.from));
    if (query.to) conditions.push(lte(facts.sentDay, query.to));
  }

  return exists(
    db
      .select({ one: sql`1` })
      .from(facts)
      .where(and(...conditions.filter(Boolean))),
  );
}

/** The `tags` array on each row, as json so one query returns everything. */
const tagsJson = sql<LeadTagChip[]>`(
  select coalesce(
    json_agg(json_build_object('id', t.id, 'name', t.name, 'color', t.color) order by t.name),
    '[]'::json
  )
  from ${leadTags} lt
  join ${tags} t on t.id = lt.tag_id and t.workspace_id = lt.workspace_id
  where lt.lead_id = ${leads.id} and lt.workspace_id = ${leads.workspaceId}
)`;

/**
 * Newest activity timestamp and summary.
 *
 * Two correlated subqueries rather than a lateral join, because the whole
 * grid is one statement and `activities_lead_created_idx` makes each of them a
 * single index seek — 50 rows is 100 seeks, which is cheaper than sorting the
 * activity table.
 */
const lastActivityAt = sql<Date | null>`(
  select max(a.created_at) from ${activities} a
  where a.lead_id = ${leads.id} and a.workspace_id = ${leads.workspaceId}
)`;

const lastActivitySummary = sql<string | null>`(
  select a.summary from ${activities} a
  where a.lead_id = ${leads.id} and a.workspace_id = ${leads.workspaceId}
  order by a.created_at desc, a.id desc
  limit 1
)`;

/**
 * Turns a sort key into an ORDER BY.
 *
 * Every ordering ends with `leads.id`. Without a unique tiebreaker, two rows
 * with the same `createdAt` can swap places between page one and page two, so
 * one of them appears twice and the other never appears at all — a paginated
 * list that silently loses rows.
 */
function orderFor(sort: SortKey, dir: "asc" | "desc"): SQL[] {
  const way = dir === "asc" ? asc : desc;
  const tail = dir === "asc" ? asc(leads.id) : desc(leads.id);

  switch (sort) {
    case "name":
      // NULLS LAST in both directions: a lead with no name is the least
      // informative row on the screen and should never head the list.
      return [
        sql`(coalesce(${leads.firstName}, '') || ' ' || coalesce(${leads.lastName}, '')) ${dir === "asc" ? sql`asc` : sql`desc`} nulls last`,
        tail,
      ];
    case "email":
      return [
        sql`${leads.email} ${dir === "asc" ? sql`asc` : sql`desc`} nulls last`,
        tail,
      ];
    case "company":
      return [
        sql`(select c.name from ${companies} c where c.id = ${leads.companyId} and c.workspace_id = ${leads.workspaceId}) ${dir === "asc" ? sql`asc` : sql`desc`} nulls last`,
        tail,
      ];
    case "stage":
      return [way(leads.stage), tail];
    case "score":
      return [way(leads.score), tail];
    case "updated":
      return [way(leads.updatedAt), tail];
    case "activity":
      return [
        sql`${lastActivityAt} ${dir === "asc" ? sql`asc` : sql`desc`} nulls last`,
        tail,
      ];
    case "created":
      return [way(leads.createdAt), tail];
  }
}

/**
 * One page of leads, plus the total the filter matches.
 *
 * **Why the ids are paged before the row is built.** The obvious shape — one
 * statement with the joins, the subqueries, the ORDER BY and the LIMIT/OFFSET —
 * is measurably wrong at depth. Postgres evaluates the SELECT list inside a
 * `Result` node *below* the `Limit`, so the three per-row subqueries run for
 * every row the OFFSET then discards: at page 100 that is 5,000 evaluations to
 * return 50 rows. Measured against 10,000 seeded leads, page one cost 10ms and
 * page 100 cost 359ms — the Phase 3 budget is 300ms, and the shape fails it.
 *
 * So the inner query selects nothing but `id`, where the OFFSET is cheap, and
 * the projection is applied to the fifty survivors. Every page then costs the
 * same 4-5ms regardless of depth, which is also the honest behaviour: the
 * operator has no reason to expect page 100 to be slower than page 1.
 *
 * The count runs alongside rather than after. Both are needed before anything
 * renders — the pager cannot draw without the total — so issuing them in
 * sequence would double the wait for no benefit.
 */
export async function searchLeads(
  workspaceId: string,
  query: LeadQuery,
): Promise<LeadPage> {
  const started = performance.now();
  const where = buildWhere(workspaceId, query);
  const order = orderFor(query.sort, query.dir);

  const pageIds = db
    .select({ id: leads.id })
    .from(leads)
    .where(where)
    .orderBy(...order)
    .limit(query.perPage)
    .offset((query.page - 1) * query.perPage);

  const [rows, totals] = await Promise.all([
    db
      .select({
        id: leads.id,
        firstName: leads.firstName,
        lastName: leads.lastName,
        title: leads.title,
        email: leads.email,
        emailStatus: leads.emailStatus,
        linkedinUrl: leads.linkedinUrl,
        stage: leads.stage,
        score: leads.score,
        source: leads.source,
        doNotContact: leads.doNotContact,
        city: leads.city,
        country: leads.country,
        createdAt: leads.createdAt,
        updatedAt: leads.updatedAt,
        companyId: leads.companyId,
        companyName: companies.name,
        companyDomain: companies.domain,
        ownerId: leads.ownerId,
        ownerName: users.name,
        tags: tagsJson,
        lastActivityAt,
        lastActivitySummary,
      })
      .from(leads)
      // Both joins carry the workspace equality as well as the key, so a
      // hypothetical id collision across tenants still cannot pull a foreign
      // company name onto the row.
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
      // The scope is repeated rather than left to the subquery. The subquery
      // already carries it, so this is redundant for correctness and cheap to
      // keep: it means no reading of this statement has to follow the nesting
      // to establish that it is scoped.
      .where(and(scopeOf(leads, workspaceId), inArray(leads.id, pageIds)))
      // Re-applied because `IN (…)` does not preserve the subquery's order.
      // Over fifty rows this costs nothing.
      .orderBy(...order),
    db.select({ value: count() }).from(leads).where(where),
  ]);

  return {
    rows: rows as LeadRow[],
    total: totals[0]?.value ?? 0,
    elapsedMs: Math.round(performance.now() - started),
  };
}

/**
 * Every lead id the filter matches, for "select all 4,312 matching".
 *
 * Capped, because a bulk action over an unbounded set is a request the operator
 * cannot cancel and the server cannot bound. The cap is surfaced in the UI
 * rather than silently truncating the selection.
 */
export const BULK_SELECTION_LIMIT = 10_000;

export async function leadIdsMatching(
  workspaceId: string,
  query: LeadQuery,
  limit: number = BULK_SELECTION_LIMIT,
): Promise<string[]> {
  const rows = await db
    .select({ id: leads.id })
    .from(leads)
    .where(buildWhere(workspaceId, query))
    .orderBy(...orderFor(query.sort, query.dir))
    .limit(limit);
  return rows.map((row) => row.id);
}

export interface LeadFacets {
  /** Rows per stage under the current filter, ignoring the stage filter itself. */
  stages: Record<string, number>;
  /** Every tag in the workspace with how many leads carry it. */
  tags: (LeadTagChip & { count: number })[];
  /** Total leads in the workspace, unfiltered — the "of 12,043" in the pager. */
  totalLeads: number;
}

export async function leadFacets(
  workspaceId: string,
  query: LeadQuery,
): Promise<LeadFacets> {
  const [stageRows, tagRows, totals] = await Promise.all([
    db
      .select({ stage: leads.stage, value: count() })
      .from(leads)
      .where(buildWhere(workspaceId, query, "stage"))
      .groupBy(leads.stage),
    db
      .select({
        id: tags.id,
        name: tags.name,
        color: tags.color,
        value: count(leadTags.id),
      })
      .from(tags)
      .leftJoin(
        leadTags,
        and(eq(leadTags.tagId, tags.id), eq(leadTags.workspaceId, tags.workspaceId)),
      )
      .where(scopeOf(tags, workspaceId))
      .groupBy(tags.id, tags.name, tags.color)
      .orderBy(asc(tags.name)),
    db.select({ value: count() }).from(leads).where(scopeOf(leads, workspaceId)),
  ]);

  const stages: Record<string, number> = {};
  for (const row of stageRows) stages[row.stage] = row.value;

  return {
    stages,
    tags: tagRows.map((row) => ({
      id: row.id,
      name: row.name,
      color: row.color,
      count: row.value,
    })),
    totalLeads: totals[0]?.value ?? 0,
  };
}
