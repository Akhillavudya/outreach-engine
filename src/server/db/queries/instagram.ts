import "server-only";

import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNull,
  isNotNull,
  lt,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import { db } from "../index";
import { instagramProspects, instagramScrapeBatches, instagramScrapeRuns } from "../schema";

/**
 * The Instagram board's read path — city tabs, then category groups.
 *
 * **Why this lives under `src/server/db/` rather than in `src/server/instagram/`.**
 * The same reason `queries/leads.ts` does, and its header states it: the scoped
 * repository addresses one table at a time with no `GROUP BY`, which is the
 * right shape for almost everything and the wrong shape for this page. "How many
 * prospects in each city, and how many of those have a phone number" is one
 * aggregate query or it is a table scan in JavaScript, and at the volume this
 * page is built for — thousands of rows, added weekly — the difference is the
 * page loading or not.
 *
 * **What replaces the scope guarantee.** `scopedDb` supplies
 * `workspace_id = $scope` so a caller cannot forget it. Hand-written SQL gets no
 * such help, so this module substitutes a narrower rule: there is exactly one
 * table here, it is reachable only through {@link scopeOf}, and every exported
 * function takes `workspaceId` as its first parameter and passes it there before
 * anything else is composed. A query in this file cannot be written that does
 * not filter by workspace, because there is nowhere else for a `where` clause to
 * come from.
 */

/** `workspace_id = $id`. The only way this file filters. */
function scopeOf(table: { workspaceId: PgColumn }, id: string): SQL {
  return eq(table.workspaceId, id);
}

/**
 * When a place or a category is missing, group under this.
 *
 * A row with no `place` predates the column or came from a hand-run script, and
 * it still has to appear somewhere — a prospect that exists but is in no tab is
 * a prospect the operator will never see again.
 */
export const UNGROUPED = "Ungrouped";

export interface BoardFilter {
  /** The city tab. `null` means every city. */
  place?: string | null;
  /** Free text over handle, display name, bio and phone. */
  search?: string;
  /** Only rows in these outreach statuses. Empty means all. */
  statuses?: readonly string[];
  /** Only rows with this web status. `null` means all. */
  webStatus?: string | null;
  /** Whether rows the operator set aside are included. */
  includeArchived?: boolean;
  /** Only rows that carry a phone number. */
  withPhoneOnly?: boolean;
}

/**
 * Every filter except the city, as one clause.
 *
 * Split out because the city tabs need the *other* filters applied while
 * counting each city — a tab reading "Shillong 219" next to a filtered list
 * showing four rows is a tab that is lying about what clicking it will do.
 */
function filterClauses(filter: BoardFilter): SQL[] {
  const t = instagramProspects;
  const clauses: SQL[] = [];

  if (!filter.includeArchived) clauses.push(isNull(t.archivedAt));

  const search = filter.search?.trim();
  if (search) {
    // Four columns, `ilike`. This table is one operator's prospect list — a few
    // thousand rows — so a trigram index would be machinery for a problem it
    // does not have. `phone` is in here because "who was that number?" is a
    // question the operator asks of their own list.
    const pattern = `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const like = (column: PgColumn): SQL =>
      sql`coalesce(${column}::text, '') ilike ${pattern} escape '\\'`;
    const match = or(
      like(t.handle),
      like(t.displayName),
      like(t.bio),
      like(t.phone),
      like(t.area),
    );
    if (match) clauses.push(match);
  }

  if (filter.statuses && filter.statuses.length > 0) {
    clauses.push(sql`${t.status}::text = any(${filter.statuses})`);
  }

  if (filter.webStatus) {
    clauses.push(sql`${t.webStatus}::text = ${filter.webStatus}`);
  }

  if (filter.withPhoneOnly) {
    clauses.push(and(isNotNull(t.phone), ne(t.phone, "")) ?? isNotNull(t.phone));
  }

  return clauses;
}

/** The scope plus the filter, which is what every statement below runs on. */
function whereFor(workspaceId: string, filter: BoardFilter, withPlace: boolean): SQL {
  const t = instagramProspects;
  const clauses = [scopeOf(t, workspaceId), ...filterClauses(filter)];

  if (withPlace && filter.place !== undefined && filter.place !== null) {
    clauses.push(
      filter.place === UNGROUPED
        ? (or(isNull(t.place), eq(t.place, "")) ?? isNull(t.place))
        : eq(t.place, filter.place),
    );
  }

  return and(...clauses) ?? scopeOf(t, workspaceId);
}

/* -------------------------------------------------------------------------
 * City tabs
 * ---------------------------------------------------------------------- */

export interface CityTab {
  place: string;
  prospects: number;
  /** How many of them could be phoned, which is the tab's second number. */
  withPhone: number;
}

/**
 * One row per city, ordered by size.
 *
 * Ordered by size rather than alphabetically on purpose: the operator works the
 * biggest list first, and a tab bar sorted A-Z buries the city they actually
 * scraped this morning behind three they finished last week.
 */
export async function listCityTabs(
  workspaceId: string,
  filter: BoardFilter = {},
): Promise<CityTab[]> {
  const t = instagramProspects;

  const rows = await db
    .select({
      place: t.place,
      prospects: count(),
      withPhone: sql<number>`count(*) filter (where ${t.phone} is not null and ${t.phone} <> '')::int`,
    })
    .from(t)
    // `withPlace: false` — the tabs are the place breakdown, so filtering by
    // one place here would leave a bar with a single tab on it.
    .where(whereFor(workspaceId, filter, false))
    // Grouped on the bare column, with the null-and-empty-string collapse done
    // in the loop below. The obvious
    // `GROUP BY coalesce(nullif(place, ''), 'Ungrouped')` does not work here:
    // Drizzle renders a column inside a `sql` template unqualified in the select
    // list and table-qualified in the GROUP BY, Postgres compares the two
    // expressions textually, and the query fails with "column must appear in the
    // GROUP BY clause" for a column that plainly does.
    .groupBy(t.place)
    .orderBy(desc(count()), asc(t.place));

  const merged = new Map<string, CityTab>();
  for (const row of rows) {
    const place = row.place?.trim() || UNGROUPED;
    const existing = merged.get(place);
    if (existing) {
      existing.prospects += Number(row.prospects);
      existing.withPhone += Number(row.withPhone);
    } else {
      merged.set(place, {
        place,
        prospects: Number(row.prospects),
        withPhone: Number(row.withPhone),
      });
    }
  }

  return sortBySize([...merged.values()], (tab) => tab.place);
}

/**
 * Biggest group first, ties broken by name.
 *
 * Re-applied after the null/empty merge rather than left to the database's
 * `ORDER BY`, because two buckets that just became one may now outrank a group
 * that was above both of them.
 */
function sortBySize<T extends { prospects: number }>(
  rows: T[],
  nameOf: (row: T) => string,
): T[] {
  return rows.sort(
    (a, b) => b.prospects - a.prospects || nameOf(a).localeCompare(nameOf(b)),
  );
}

/* -------------------------------------------------------------------------
 * Category groups
 * ---------------------------------------------------------------------- */

export interface CategoryGroup {
  category: string;
  prospects: number;
  withPhone: number;
  /** Not yet messaged — the number that says how much work is left in here. */
  untouched: number;
}

/**
 * The collapsible sections inside one city tab.
 *
 * Counted separately from the rows themselves rather than derived from them,
 * because the rows are paginated and the counts must not be. A group header
 * reading "12" above fifty rows would be describing the page instead of the
 * group.
 */
export async function listCategoryGroups(
  workspaceId: string,
  filter: BoardFilter = {},
): Promise<CategoryGroup[]> {
  const t = instagramProspects;

  const rows = await db
    .select({
      category: t.category,
      prospects: count(),
      withPhone: sql<number>`count(*) filter (where ${t.phone} is not null and ${t.phone} <> '')::int`,
      untouched: sql<number>`count(*) filter (where ${t.status} = 'new')::int`,
    })
    .from(t)
    .where(whereFor(workspaceId, filter, true))
    // Bare column, merged below — see the note in `listCityTabs`.
    .groupBy(t.category)
    .orderBy(desc(count()), asc(t.category));

  const merged = new Map<string, CategoryGroup>();
  for (const row of rows) {
    const category = row.category?.trim() || UNGROUPED;
    const existing = merged.get(category);
    if (existing) {
      existing.prospects += Number(row.prospects);
      existing.withPhone += Number(row.withPhone);
      existing.untouched += Number(row.untouched);
    } else {
      merged.set(category, {
        category,
        prospects: Number(row.prospects),
        withPhone: Number(row.withPhone),
        untouched: Number(row.untouched),
      });
    }
  }

  return sortBySize([...merged.values()], (group) => group.category);
}

/**
 * Which search phrases actually found something, per category.
 *
 * Feeds the "found via" line under a group header, and it is worth the extra
 * query for a reason beyond decoration: it is the only feedback loop the
 * taxonomy has. A term that returns nothing across four cities is a term to
 * rewrite, and without this the operator would have no way of knowing which of
 * the six phrasings under "Cleaning" is dead weight.
 *
 * Returned as a flat map rather than joined into {@link listCategoryGroups}
 * because that query is one row per category and this is one row per category
 * *per term*; folding them together would mean either a second aggregate over
 * an already-aggregated set or `array_agg` output to unpick in TypeScript.
 */
export async function listSearchTerms(
  workspaceId: string,
  filter: BoardFilter = {},
): Promise<Map<string, string[]>> {
  const t = instagramProspects;

  const rows = await db
    .select({ category: t.category, term: t.searchTerm, found: count() })
    .from(t)
    .where(and(whereFor(workspaceId, filter, true), isNotNull(t.searchTerm)))
    // Bare columns, merged below — see the note in `listCityTabs`.
    .groupBy(t.category, t.searchTerm)
    .orderBy(desc(count()));

  const byCategory = new Map<string, string[]>();
  for (const row of rows) {
    const term = row.term?.trim();
    if (!term) continue;
    const category = row.category?.trim() || UNGROUPED;
    const bucket = byCategory.get(category);
    // Already ordered by how much each term found, so the most productive
    // phrasing is the one that survives a truncated list in the UI.
    if (bucket) bucket.push(term);
    else byCategory.set(category, [term]);
  }

  return byCategory;
}

/* -------------------------------------------------------------------------
 * Batches
 * ---------------------------------------------------------------------- */

export interface LiveBatch {
  id: string;
  workspaceId: string;
  status: "running" | "blocked";
  lastRunAt: Date | null;
  consecutiveBlocks: number;
}

/**
 * Every batch that still wants searches run, across every workspace.
 *
 * The one query in the batch machinery that crosses tenants, and it does so for
 * the same reason {@link claimUncheckedWebsites} does: the tick is a cron with
 * no workspace of its own, and the alternative is enumerating workspaces to ask
 * each one whether it has anything to do. It returns ids only. Every write that
 * follows goes through a `scopedDb` opened on the `workspaceId` returned here,
 * so §0 rule 9 holds where it matters — at the write.
 */
export async function liveBatches(): Promise<LiveBatch[]> {
  const t = instagramScrapeBatches;

  const rows = await db
    .select({
      id: t.id,
      workspaceId: t.workspaceId,
      status: t.status,
      lastRunAt: t.lastRunAt,
      consecutiveBlocks: t.consecutiveBlocks,
    })
    .from(t)
    .where(inArray(t.status, ["running", "blocked"]))
    .orderBy(asc(t.createdAt));

  return rows.filter(
    (row): row is LiveBatch => row.status === "running" || row.status === "blocked",
  );
}

/**
 * Marks every unstarted search in a batch as cancelled.
 *
 * One statement rather than a loop through the scoped repository, and the reason
 * is scale rather than taste: stopping a sweep of a large city cancels a few
 * thousand rows, and the repository writes an audit entry per row. Four thousand
 * audit entries recording "the operator pressed Stop once" is not a better
 * record than one, it is a worse one.
 *
 * Scoped by workspace *and* batch. The batch id alone would be enough — ids are
 * uuids — but this file's rule is that no statement in it goes out without the
 * workspace filter, and a rule with an exception for the cases that look safe is
 * not a rule.
 */
export async function cancelPendingBatchRuns(
  workspaceId: string,
  batchId: string,
): Promise<number> {
  const t = instagramScrapeRuns;

  const cancelled = await db
    .update(t)
    .set({ status: "cancelled", finishedAt: new Date() })
    .where(
      and(scopeOf(t, workspaceId), eq(t.batchId, batchId), eq(t.status, "pending")),
    )
    .returning({ id: t.id });

  return cancelled.length;
}

/* -------------------------------------------------------------------------
 * The rows themselves
 * ---------------------------------------------------------------------- */

export interface BoardRow {
  id: string;
  handle: string;
  displayName: string | null;
  bio: string | null;
  followers: number | null;
  websiteUrl: string | null;
  webStatus: string;
  webCheckedAt: Date | null;
  category: string | null;
  place: string | null;
  area: string | null;
  phone: string | null;
  status: string;
  draftBody: string | null;
  sentBody: string | null;
  sentAt: Date | null;
  notes: string | null;
  archivedAt: Date | null;
  sourceQuery: string;
}

/**
 * The rows for one city, ready to be grouped by category in the component.
 *
 * Grouped in TypeScript rather than in SQL because the grouping is presentation
 * — a `<tbody>` per category — and the alternative is one query per category,
 * which is a round trip per section for a page that already knows how many
 * sections there are.
 *
 * `limit` is a safety rail rather than pagination. The board's whole premise is
 * that a city is worked in one sitting, and a "next page" button between the
 * dental clinics and the gyms would break the grouping it exists to show.
 */
export async function listBoardRows(
  workspaceId: string,
  filter: BoardFilter = {},
  limit = 2_000,
): Promise<BoardRow[]> {
  const t = instagramProspects;

  return db
    .select({
      id: t.id,
      handle: t.handle,
      displayName: t.displayName,
      bio: t.bio,
      followers: t.followers,
      websiteUrl: t.websiteUrl,
      webStatus: sql<string>`${t.webStatus}::text`,
      webCheckedAt: t.webCheckedAt,
      category: t.category,
      place: t.place,
      area: t.area,
      phone: t.phone,
      status: sql<string>`${t.status}::text`,
      draftBody: t.draftBody,
      sentBody: t.sentBody,
      sentAt: t.sentAt,
      notes: t.notes,
      archivedAt: t.archivedAt,
      sourceQuery: t.sourceQuery,
    })
    .from(t)
    .where(whereFor(workspaceId, filter, true))
    // Categories together, then the ones worth doing first inside each: a
    // business with a phone number and no website is the best prospect on the
    // page, and this ordering puts it at the top of its own section without the
    // operator sorting anything.
    .orderBy(
      asc(sql`coalesce(nullif(${t.category}, ''), ${UNGROUPED})`),
      desc(sql`(${t.phone} is not null and ${t.phone} <> '')`),
      desc(sql`(${t.webStatus} in ('none', 'dead', 'parked'))`),
      desc(t.followers),
      asc(t.handle),
    )
    .limit(limit);
}

/** How many rows match, before the limit. Drives "showing 500 of 1,240". */
export async function countBoardRows(
  workspaceId: string,
  filter: BoardFilter = {},
): Promise<number> {
  const rows = await db
    .select({ value: count() })
    .from(instagramProspects)
    .where(whereFor(workspaceId, filter, true));
  return Number(rows[0]?.value ?? 0);
}

/* -------------------------------------------------------------------------
 * The webcheck job's claim query
 * ---------------------------------------------------------------------- */

/**
 * Prospects whose bio link has never been probed, or was probed long enough ago
 * to be worth asking again.
 *
 * Not a `scopedDb` call because it deliberately crosses workspaces: the job runs
 * on a cron with no operator attached, and the alternative — enumerate every
 * workspace, then query each — is N round trips to build a list this returns in
 * one. The workspace id comes back on every row so the handler can open a
 * correctly-scoped handle before it writes anything.
 */
export async function claimUncheckedWebsites(
  staleBefore: Date,
  limit: number,
): Promise<{ id: string; workspaceId: string; websiteUrl: string | null }[]> {
  const t = instagramProspects;

  return db
    .select({ id: t.id, workspaceId: t.workspaceId, websiteUrl: t.websiteUrl })
    .from(t)
    .where(
      and(
        isNull(t.archivedAt),
        or(isNull(t.webCheckedAt), lt(t.webCheckedAt, staleBefore)),
      ),
    )
    // Never-checked rows first: a blank column is a worse experience than a
    // stale one, and the operator is waiting on the former.
    .orderBy(asc(sql`${t.webCheckedAt} is not null`), asc(t.webCheckedAt), desc(t.discoveredAt))
    .limit(limit);
}

/**
 * How many rows the webcheck job still has to get through, for the UI.
 *
 * Takes a time-to-live rather than a cutoff instant, and computes the cutoff
 * itself. That is not a stylistic preference: the caller is a React Server
 * Component, and `Date.now()` in a component body is an impure call the compiler
 * rejects — correctly, since a value that changes between two renders of the
 * same output is exactly what it is there to catch. The clock reading belongs in
 * the query, which is not a component.
 */
export async function countUncheckedWebsites(
  workspaceId: string,
  ttlMs: number,
): Promise<number> {
  const t = instagramProspects;
  const staleBefore = new Date(Date.now() - ttlMs);

  const rows = await db
    .select({ value: count() })
    .from(t)
    .where(
      and(
        scopeOf(t, workspaceId),
        isNull(t.archivedAt),
        or(isNull(t.webCheckedAt), lt(t.webCheckedAt, staleBefore)),
      ),
    );

  return Number(rows[0]?.value ?? 0);
}
