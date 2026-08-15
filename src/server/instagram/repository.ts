import { and, desc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";

import type { ScopedDb, WhereBuilder } from "@/server/db/scoped";
import type { TenantRow } from "@/server/db/tenancy";

import { mineBio } from "./mine";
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

export type InstagramWebStatus = InstagramProspect["webStatus"];

export const INSTAGRAM_WEB_STATUSES = [
  "unknown",
  "none",
  "live",
  "dead",
  "parked",
] as const satisfies readonly InstagramWebStatus[];

/**
 * Web statuses that are a reason to get in touch.
 *
 * `none`, `dead` and `parked` all mean the same thing commercially — this
 * business has no working website — and grouping them here rather than at each
 * call site is what keeps the board's filter, its sort order and its counts
 * agreeing about which prospects are the good ones.
 */
export const PITCHABLE_WEB_STATUSES: readonly InstagramWebStatus[] = [
  "none",
  "dead",
  "parked",
];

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
  /** The board's grouping label — a taxonomy category, or whatever was typed. */
  category: string;
  /** The exact phrase searched, where one came from the taxonomy. */
  searchTerm?: string | null;
  /** The city. Always the city — the board tabs by this. */
  place: string;
  /**
   * The part of town the search was aimed at, where it was aimed at one.
   *
   * Used only as a fallback for `area`, and only when the bio gives nothing
   * better. It is weaker evidence than a bio — a search for Venice does return
   * the occasional business in Santa Monica — but the column's job is grouping a
   * list into a morning's route, and an approximate neighbourhood does that
   * where a blank does not. A location the business stated about itself always
   * wins over one inferred from the query.
   */
  locality?: string | null;
}

export interface SaveContextWithQuery extends SaveContext {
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
  context: SaveContextWithQuery,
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
      fresh.map((p) => {
        // Mined at write time rather than at read time, so the columns can be
        // grouped, counted and filtered in SQL. Re-mining a bio on every page
        // render would make "how many of these can I phone?" a table scan
        // through a regex.
        const mined = mineBio(p.bio, context.place);
        return {
          handle: p.handle,
          profileUrl: p.profileUrl,
          displayName: p.displayName,
          bio: p.bio,
          followers: p.followers,
          websiteUrl: p.websiteUrl,
          // A row with no link needs no probe, and saying so here rather than
          // making the job discover it saves the job the visit.
          webStatus: p.websiteUrl ? ("unknown" as const) : ("none" as const),
          phone: mined.phone,
          // What the business said about itself, else where we went looking.
          area: mined.area ?? context.locality ?? null,
          category: context.category,
          searchTerm: context.searchTerm ?? null,
          place: context.place,
          sourceQuery: context.sourceQuery,
          raw: p as unknown,
        };
      }),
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
    if (!row.websiteUrl && prospect.websiteUrl) {
      patch["websiteUrl"] = prospect.websiteUrl;
      // A link that has just arrived has never been probed, whatever the column
      // said a moment ago — a row that was `none` because it had no site is not
      // `none` any more.
      patch["webStatus"] = "unknown";
      patch["webCheckedAt"] = null;
      patch["webStatusCode"] = null;
    }
    if (!row.profileUrl && prospect.profileUrl) patch["profileUrl"] = prospect.profileUrl;

    // The bio is where the phone and the area come from, so a sighting that
    // carries one where the stored row does not is worth re-mining. Mined from
    // whichever bio the row will actually end up with, not from the old one.
    const bio = (patch["bio"] as string | undefined) ?? row.bio;
    if (bio && (!row.phone || !row.area)) {
      const mined = mineBio(bio, row.place);
      if (!row.phone && mined.phone) patch["phone"] = mined.phone;
      if (!row.area && mined.area) patch["area"] = mined.area;
    }
    // A second sighting under a locality search is how an account found by an
    // early city-wide run gets an area at all. Still only ever fills a null.
    if (!row.area && !patch["area"] && context.locality) patch["area"] = context.locality;
    // Likewise the search term: the row was found once without one, and this
    // sighting knows which phrase surfaced it.
    if (!row.searchTerm && context.searchTerm) patch["searchTerm"] = context.searchTerm;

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

/**
 * The most recent hand-started runs, newest first.
 *
 * Batch runs are excluded, and not as a tidiness measure. A sweep writes
 * hundreds of run rows, so without this filter the "earlier searches" list under
 * the one-off search form would show nothing but last night's sweep — burying
 * the handful of searches the operator actually typed, which is the only thing
 * that list is for. The sweep has its own panel and its own progress.
 */
export async function listRuns(
  data: ScopedDb,
  limit = 5,
): Promise<InstagramScrapeRun[]> {
  return data.instagramScrapeRuns.findMany({
    where: (t) => isNull(t.batchId),
    orderBy: (t) => [desc(t.createdAt), desc(t.id)],
    limit,
  });
}

/**
 * The run currently queued or working, if there is one.
 *
 * `findFirst` rather than a count: the page needs the row itself to show what
 * it is searching for and how far it has got.
 *
 * Sees batch runs too, which is what makes it the right guard for
 * `startScrapeAction` — one browser, one search, whoever asked for it.
 */
export async function activeRun(
  data: ScopedDb,
): Promise<InstagramScrapeRun | undefined> {
  return data.instagramScrapeRuns.findFirst({
    where: (t) => inArray(t.status, [...ACTIVE_RUN_STATUSES]),
    orderBy: (t) => [desc(t.createdAt)],
  });
}

/**
 * The hand-started run in flight, if there is one.
 *
 * What the one-off panel displays and polls on, as distinct from what
 * {@link activeRun} guards against. The difference matters for one reason: a
 * sweep keeps a run in flight for eight hours, and a panel that treated that as
 * its own would poll the database every three seconds all night to redraw a
 * progress bar for a search nobody started from that form.
 */
export async function activeManualRun(
  data: ScopedDb,
): Promise<InstagramScrapeRun | undefined> {
  return data.instagramScrapeRuns.findFirst({
    where: (t) => and(isNull(t.batchId), inArray(t.status, [...ACTIVE_RUN_STATUSES])),
    orderBy: (t) => [desc(t.createdAt)],
  });
}

/* -------------------------------------------------------------------------
 * Batches
 * ---------------------------------------------------------------------- */

export type InstagramScrapeBatch = TenantRow<"instagramScrapeBatches">;

export type InstagramBatchStatus = InstagramScrapeBatch["status"];

/**
 * Batch statuses that still have searches to run.
 *
 * `blocked` is in here and `paused` is not, and that is the whole distinction
 * between them: a blocked batch put itself down and will pick itself back up
 * after a cooldown, so the tick must keep looking at it. A paused one is waiting
 * for a person.
 */
export const LIVE_BATCH_STATUSES: readonly InstagramBatchStatus[] = ["running", "blocked"];

/** Statuses a batch can still be resumed from. */
export const RESUMABLE_BATCH_STATUSES: readonly InstagramBatchStatus[] = [
  "paused",
  "blocked",
];

/** Statuses that mean the batch is over, one way or another. */
export const FINISHED_BATCH_STATUSES: readonly InstagramBatchStatus[] = ["done", "stopped"];

export interface CreateBatchInput {
  city: string;
  categoryIds: readonly string[];
  localities: readonly string[];
  engine: string;
  style: string;
  region: string;
  pages: number;
}

export interface PlannedRunRow {
  position: number;
  category: string;
  searchTerm: string;
  locality: string | null;
  place: string;
}

/**
 * Writes a batch and its whole plan.
 *
 * Both halves in one call because a batch row with no runs is a progress bar
 * that never moves, and runs with no batch are searches nothing will ever start.
 * They are not in one transaction — `ScopedDb` writes an audit row per statement
 * and does not expose one — so the ordering is chosen to fail safely: the batch
 * exists first, and a crash between the two leaves a batch that reports zero of
 * N done and can be stopped, rather than orphaned runs that the tick would find
 * and drive with no batch to report to.
 */
export async function createBatch(
  data: ScopedDb,
  input: CreateBatchInput,
  plan: readonly PlannedRunRow[],
): Promise<InstagramScrapeBatch> {
  const batch = await data.instagramScrapeBatches.insert(
    {
      city: input.city,
      categoryIds: [...input.categoryIds],
      localities: [...input.localities],
      engine: input.engine,
      style: input.style,
      region: input.region,
      pages: input.pages,
      status: "running",
      totalRuns: plan.length,
      startedAt: new Date(),
    },
    "instagramScrapeBatch.create",
  );

  // Chunked because a seventy-category sweep of a large city is a few thousand
  // rows, and one statement with a few thousand parameter sets is where a
  // driver's placeholder limit lives.
  const CHUNK = 500;
  for (let i = 0; i < plan.length; i += CHUNK) {
    await data.instagramScrapeRuns.insertMany(
      plan.slice(i, i + CHUNK).map((run) => ({
        batchId: batch.id,
        position: run.position,
        status: "pending" as const,
        category: run.category,
        searchTerm: run.searchTerm,
        locality: run.locality,
        place: run.place,
        engine: input.engine,
        style: input.style,
        region: input.region,
        pages: input.pages,
      })),
      "instagramScrapeRun.plan",
    );
  }

  return batch;
}

/** The newest batch that is not finished, if there is one. */
export async function activeBatch(
  data: ScopedDb,
): Promise<InstagramScrapeBatch | undefined> {
  return data.instagramScrapeBatches.findFirst({
    where: (t) => inArray(t.status, [...LIVE_BATCH_STATUSES, "paused"]),
    orderBy: (t) => [desc(t.createdAt)],
  });
}

/** The most recent batches, newest first. */
export async function listBatches(
  data: ScopedDb,
  limit = 5,
): Promise<InstagramScrapeBatch[]> {
  return data.instagramScrapeBatches.findMany({
    orderBy: (t) => [desc(t.createdAt), desc(t.id)],
    limit,
  });
}

/**
 * Which search a batch is on, for the progress line.
 *
 * The one currently queued or running, or — between searches, which is where a
 * paced batch spends most of its time — the next one waiting. Either way it is
 * the answer to "what is it doing?", which is what the operator is asking.
 */
export async function currentBatchRun(
  data: ScopedDb,
  batchId: string,
): Promise<InstagramScrapeRun | undefined> {
  const live = await data.instagramScrapeRuns.findFirst({
    where: (t) =>
      and(eq(t.batchId, batchId), inArray(t.status, [...ACTIVE_RUN_STATUSES])),
    orderBy: (t) => [t.position],
  });
  if (live) return live;

  return data.instagramScrapeRuns.findFirst({
    where: (t) => and(eq(t.batchId, batchId), eq(t.status, "pending")),
    orderBy: (t) => [t.position],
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
