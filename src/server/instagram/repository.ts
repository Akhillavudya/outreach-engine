import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";

import type { ScopedDb, WhereBuilder } from "@/server/db/scoped";
import type { TenantRow } from "@/server/db/tenancy";

import type { ParsedProspect } from "./serp";

/**
 * Reads and writes for `instagram_prospects`.
 *
 * Every statement goes through {@link ScopedDb}, so the workspace filter is
 * supplied by the data layer rather than by the caller remembering it (§0 rule
 * 9), and every write lands in `auditLog` in the same transaction.
 */

export type InstagramProspect = TenantRow<"instagramProspects">;

export type InstagramStatus = InstagramProspect["status"];

export const INSTAGRAM_STATUSES = [
  "new",
  "sent",
  "skipped",
  "replied",
  "won",
  "dnc",
] as const satisfies readonly InstagramStatus[];

/** Statuses that mean "do not message this account again". */
export const FINISHED_STATUSES: readonly InstagramStatus[] = ["won", "dnc"];

export interface SaveContext {
  category: string;
  place: string;
  sourceQuery: string;
}

export interface SaveOutcome {
  created: number;
  /** Existing rows that gained a field they did not have before. */
  enriched: number;
  /** Existing rows that had nothing new to offer. */
  unchanged: number;
}

/**
 * Stores a page of scraped prospects.
 *
 * Re-running an overlapping search is expected, not exceptional — "cleaning
 * services California" and "cleaning company Los Angeles" return many of the
 * same accounts — so this is written to be safe to run repeatedly (§0 rule 7).
 * An account already present is never duplicated and never reset: its status,
 * its draft and its sent history are the operator's work, and a re-scrape must
 * not touch them.
 *
 * What a re-scrape *may* do is fill a gap. Google shows the bio on some result
 * pages and not others, so a second sighting that carries a bio where the first
 * did not is an improvement worth taking. Fields that already hold a value are
 * left exactly as they are.
 */
export async function saveProspects(
  data: ScopedDb,
  prospects: readonly ParsedProspect[],
  context: SaveContext,
): Promise<SaveOutcome> {
  if (prospects.length === 0) return { created: 0, enriched: 0, unchanged: 0 };

  // De-duplicate within the batch first: a single result page can list the same
  // account twice, and `insertMany` would hit the unique index rather than the
  // "already known" path below.
  const byHandle = new Map<string, ParsedProspect>();
  for (const prospect of prospects) {
    const key = prospect.handle.toLowerCase();
    if (!byHandle.has(key)) byHandle.set(key, prospect);
  }
  const batch = [...byHandle.values()];

  const existing = await data.instagramProspects.findMany({
    where: (t) =>
      inArray(
        t.handle,
        batch.map((p) => p.handle),
      ),
  });

  // `handle` is citext, so the database matched case-insensitively; the map
  // has to as well or an existing "@BestMaids" would be treated as new and the
  // insert would fail on the unique index.
  const known = new Map(existing.map((row) => [row.handle.toLowerCase(), row]));

  const fresh = batch.filter((p) => !known.has(p.handle.toLowerCase()));
  const seen = batch.filter((p) => known.has(p.handle.toLowerCase()));

  if (fresh.length > 0) {
    await data.instagramProspects.insertMany(
      fresh.map((p) => ({
        handle: p.handle,
        profileUrl: p.profileUrl,
        displayName: p.displayName,
        bio: p.bio,
        followers: p.followers,
        websiteUrl: p.websiteUrl,
        category: context.category,
        place: context.place,
        sourceQuery: context.sourceQuery,
        raw: p as unknown,
      })),
      "instagramProspect.discover",
    );
  }

  let enriched = 0;
  for (const prospect of seen) {
    const row = known.get(prospect.handle.toLowerCase());
    if (!row) continue;

    // Only ever fills nulls. Never overwrites, never clears.
    const patch: Record<string, unknown> = {};
    if (!row.displayName && prospect.displayName) patch["displayName"] = prospect.displayName;
    if (!row.bio && prospect.bio) patch["bio"] = prospect.bio;
    if (row.followers === null && prospect.followers !== null) {
      patch["followers"] = prospect.followers;
    }
    if (!row.websiteUrl && prospect.websiteUrl) patch["websiteUrl"] = prospect.websiteUrl;
    if (!row.profileUrl && prospect.profileUrl) patch["profileUrl"] = prospect.profileUrl;

    if (Object.keys(patch).length === 0) continue;

    await data.instagramProspects.update(row.id, patch, "instagramProspect.enrich");
    enriched += 1;
  }

  return {
    created: fresh.length,
    enriched,
    unchanged: seen.length - enriched,
  };
}

/* -------------------------------------------------------------------------
 * Scrape runs
 * ---------------------------------------------------------------------- */

export type InstagramScrapeRun = TenantRow<"instagramScrapeRuns">;

export type InstagramScrapeRunStatus = InstagramScrapeRun["status"];

/**
 * Statuses that mean the worker has not finished with this run.
 *
 * Used for three things that must agree with each other: whether the form is
 * disabled, whether the page keeps polling, and whether a new run may be
 * started at all. Deriving all three from one list is what stops the page
 * polling forever next to a button that says it is idle.
 */
export const ACTIVE_RUN_STATUSES: readonly InstagramScrapeRunStatus[] = [
  "queued",
  "running",
];

/** The most recent runs, newest first. */
export async function listRuns(
  data: ScopedDb,
  limit = 5,
): Promise<InstagramScrapeRun[]> {
  return data.instagramScrapeRuns.findMany({
    orderBy: (t) => [desc(t.createdAt), desc(t.id)],
    limit,
  });
}

/**
 * The run currently queued or working, if there is one.
 *
 * `findFirst` rather than a count: the page needs the row itself to show what
 * it is searching for and how far it has got.
 */
export async function activeRun(
  data: ScopedDb,
): Promise<InstagramScrapeRun | undefined> {
  return data.instagramScrapeRuns.findFirst({
    where: (t) => inArray(t.status, [...ACTIVE_RUN_STATUSES]),
    orderBy: (t) => [desc(t.createdAt)],
  });
}

export interface ListFilter {
  status?: InstagramStatus | "all";
  /** Matches handle, display name or bio. */
  search?: string;
  /** Hide accounts below this follower count. Null followers always pass. */
  minFollowers?: number;
  limit?: number;
  offset?: number;
}

export const DEFAULT_PAGE_SIZE = 50;

export async function listProspects(
  data: ScopedDb,
  filter: ListFilter = {},
): Promise<InstagramProspect[]> {
  return data.instagramProspects.findMany({
    where: buildWhere(filter),
    orderBy: (t) => [desc(t.discoveredAt), desc(t.id)],
    limit: filter.limit ?? DEFAULT_PAGE_SIZE,
    offset: filter.offset ?? 0,
  });
}

export async function countProspects(
  data: ScopedDb,
  filter: ListFilter = {},
): Promise<number> {
  return data.instagramProspects.count(buildWhere(filter));
}

/**
 * How many prospects sit in each status.
 *
 * Six `count(*)`s issued together rather than one grouped query, because the
 * scoped data layer deliberately exposes no `GROUP BY` — every statement it
 * builds carries the workspace filter, and an escape hatch for aggregates
 * would be a second query path that has to be trusted to keep it. Each of
 * these is an index-only scan on `(workspace_id, status)`, and they run in
 * parallel, so the cost is one round trip's latency rather than six.
 */
export async function statusCounts(
  data: ScopedDb,
): Promise<Record<InstagramStatus, number>> {
  const counts = await Promise.all(
    INSTAGRAM_STATUSES.map(async (status) => {
      const value = await data.instagramProspects.count((t) => eq(t.status, status));
      return [status, value] as const;
    }),
  );

  return Object.fromEntries(counts) as Record<InstagramStatus, number>;
}

function buildWhere(filter: ListFilter): WhereBuilder<"instagramProspects"> {
  return (t) => {
    const clauses: SQL[] = [];

    if (filter.status && filter.status !== "all") {
      clauses.push(eq(t.status, filter.status));
    }

    const search = filter.search?.trim();
    if (search) {
      // `ilike` on three columns. The table is a few thousand rows at most —
      // one operator's prospect list, not a corpus — so a trigram index would
      // be machinery for a problem this does not have.
      const pattern = `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      clauses.push(
        sql`(${t.handle}::text ilike ${pattern} escape '\\'
             or coalesce(${t.displayName}, '') ilike ${pattern} escape '\\'
             or coalesce(${t.bio}, '') ilike ${pattern} escape '\\')`,
      );
    }

    if (filter.minFollowers !== undefined && filter.minFollowers > 0) {
      // Null followers pass: "we do not know" must not be filtered out as
      // though it meant "zero".
      clauses.push(
        sql`(${t.followers} is null or ${t.followers} >= ${filter.minFollowers})`,
      );
    }

    return clauses.length === 0 ? undefined : and(...clauses);
  };
}
