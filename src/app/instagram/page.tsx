import { redirect } from "next/navigation";

import { getSession } from "@/server/auth";
import {
  countBoardRows,
  countUncheckedWebsites,
  listBoardRows,
  listCategoryGroups,
  listCityTabs,
  listSearchTerms,
  UNGROUPED,
  type BoardFilter,
} from "@/server/db/queries/instagram";
import { scopedDb } from "@/server/db/scoped";
import { linksFor } from "@/server/instagram/links";
import {
  activeBatch,
  activeManualRun,
  currentBatchRun,
  listBatches,
  listRuns,
  statusCounts,
  INSTAGRAM_STATUSES,
  INSTAGRAM_WEB_STATUSES,
  type InstagramScrapeBatch,
  type InstagramScrapeRun,
  type InstagramStatus,
  type InstagramWebStatus,
} from "@/server/instagram/repository";
import { WEBCHECK_TTL_MS } from "@/worker/jobs/instagram-webcheck";

import { ProspectBoard, type BoardCategory, type ProspectView } from "./prospect-board";
import { ScrapePanel, type RunView } from "./scrape-panel";
import { SweepPanel, type BatchView } from "./sweep-panel";

export const metadata = { title: "Instagram" };

/**
 * The locality lookup is the slowest thing on this page's write path.
 *
 * It runs in a Server Action, which inherits this route's duration budget, and
 * two OpenStreetMap calls against a large city's bounding box take eight seconds
 * warm and half a minute cold. The platform default is shorter than that, and
 * the failure it produces is an opaque platform error rather than the message
 * `findLocalities` goes to the trouble of writing.
 */
export const maxDuration = 60;

/**
 * The Instagram DM console.
 *
 * A second outreach channel that shares nothing with the email side except the
 * database connection and the model. It has its own table
 * (`instagram_prospects`), its own prompt (`instagram.dm`) and its own
 * workflow, and none of the email pipeline — enrollments, sequences, the send
 * worker, suppressions — can see any of it. That separation is the point:
 * an Instagram handle carries no email address, and a row that cannot be
 * emailed has no business sitting in the table the send worker reads.
 *
 * Nothing on this page sends anything. Instagram exposes no API for messaging
 * an account you have no thread with, so the application's role is the one the
 * Lead Generator's cockpit has with WhatsApp: it decides who to message, writes
 * what to say, opens the thread, and records what the operator did.
 *
 * ## Why the page is shaped as a board
 *
 * Because a thousand prospects in one list is not a workable morning. The Lead
 * Generator settled this shape years ago and it is copied here deliberately: a
 * tab per city, collapsible groups per category inside it, one compact row per
 * business. The operator picks a city, opens one category, and works down it —
 * every row on screen is the same kind of business in the same town, which means
 * the same message with a different name in it.
 */

interface SearchParams {
  city?: string;
  status?: string;
  web?: string;
  q?: string;
  phone?: string;
  archived?: string;
  open?: string;
}

/** The board never paginates. This is the rail that stops one city from OOMing. */
const MAX_ROWS = 2_000;

export default async function InstagramPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}): Promise<React.JSX.Element> {
  const session = await getSession();
  if (!session?.user?.workspaceId || !session.user.id) redirect("/login");

  const workspaceId = session.user.workspaceId;
  const data = scopedDb(workspaceId, { userId: session.user.id });
  const params = await searchParams;

  const status = parseStatus(params.status);
  const web = parseWebStatus(params.web);
  const search = params.q?.trim() ?? "";
  const withPhoneOnly = params.phone === "1";
  const includeArchived = params.archived === "1";

  const filter: BoardFilter = {
    ...(search ? { search } : {}),
    ...(status === "all" ? {} : { statuses: [status] }),
    ...(web === "all" ? {} : { webStatus: web }),
    withPhoneOnly,
    includeArchived,
  };

  // The city tabs have to be known before the rows can be asked for, because
  // "no city in the URL" means "the biggest one" rather than "all of them" —
  // opening this page on every prospect in every city is the state the board
  // exists to avoid.
  const cities = await listCityTabs(workspaceId, filter);
  const city = pickCity(params.city, cities.map((tab) => tab.place));

  const scoped: BoardFilter = { ...filter, place: city };

  // Issued together: the page cannot render until all of them are in, so
  // serialising them would add round trips for nothing.
  const [rows, matching, groups, terms, counts, running, runs, unchecked, sweep, sweeps] =
    await Promise.all([
      listBoardRows(workspaceId, scoped, MAX_ROWS),
      countBoardRows(workspaceId, scoped),
      listCategoryGroups(workspaceId, scoped),
      listSearchTerms(workspaceId, scoped),
      statusCounts(data),
      activeManualRun(data),
      listRuns(data, 6),
      countUncheckedWebsites(workspaceId, WEBCHECK_TTL_MS),
      activeBatch(data),
      listBatches(data, 6),
    ]);

  // One extra query, and only when there is a sweep to describe. The panel's
  // "Now: kitchen remodelers in Venice" line is what turns a progress bar into
  // something the operator can tell is actually moving.
  const currentRun = sweep ? await currentBatchRun(data, sweep.id) : undefined;

  // Grouped here rather than in SQL because the grouping is presentation — one
  // `<tbody>` per category — and the alternative is a round trip per section.
  // The row order already places the categories together, so this is one pass.
  const byCategory = new Map<string, ProspectView[]>();
  for (const row of rows) {
    const key = row.category?.trim() || UNGROUPED;
    const bucket = byCategory.get(key);
    const view: ProspectView = {
      id: row.id,
      handle: row.handle,
      displayName: row.displayName,
      bio: row.bio,
      followers: row.followers,
      websiteUrl: row.websiteUrl,
      webStatus: row.webStatus as InstagramWebStatus,
      webCheckedAt: row.webCheckedAt?.toISOString() ?? null,
      category: row.category,
      place: row.place,
      area: row.area,
      phone: row.phone,
      sourceQuery: row.sourceQuery,
      status: row.status as InstagramStatus,
      draftBody: row.draftBody,
      sentBody: row.sentBody,
      sentAt: row.sentAt?.toISOString() ?? null,
      notes: row.notes,
      archived: row.archivedAt !== null,
      links: linksFor(row.handle, row.displayName, row.area, row.place),
    };
    if (bucket) bucket.push(view);
    else byCategory.set(key, [view]);
  }

  // Driven by the aggregate rather than by the map, so a group's header counts
  // the whole group even when `MAX_ROWS` truncated the rows underneath it.
  const categories: BoardCategory[] = groups.map((group) => ({
    category: group.category,
    prospects: group.prospects,
    withPhone: group.withPhone,
    untouched: group.untouched,
    terms: terms.get(group.category) ?? [],
    rows: byCategory.get(group.category) ?? [],
  }));

  const totalDiscovered = Object.values(counts).reduce((sum, n) => sum + n, 0);

  return (
    <main className="mx-auto flex w-full max-w-[110rem] flex-1 flex-col gap-4 px-4 py-6 sm:px-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="text-lg font-semibold tracking-tight">Instagram</h1>
          <p className="max-w-prose text-sm text-muted-foreground">
            Business accounts found through a search engine, kept entirely apart from the
            email pipeline. Draft a message, copy it, open the thread, send it yourself —
            then record it here. Instagram has no API that would let this app send for you.
          </p>
        </div>
        {totalDiscovered > 0 ? (
          <p className="text-xs text-muted-foreground">
            <span className="font-mono text-foreground tabular-nums">
              {totalDiscovered.toLocaleString()}
            </span>{" "}
            found ·{" "}
            <span className="font-mono text-foreground tabular-nums">
              {counts.new.toLocaleString()}
            </span>{" "}
            not yet messaged
          </p>
        ) : null}
      </header>

      <SweepPanel
        activeBatch={sweep ? toBatchView(sweep, currentRun) : null}
        recentBatches={sweeps.map((batch) =>
          toBatchView(batch, batch.id === sweep?.id ? currentRun : undefined),
        )}
      />

      <ScrapePanel
        activeRun={running ? toRunView(running) : null}
        recentRuns={runs.map(toRunView)}
        sweepRunning={sweep?.status === "running"}
      />

      {totalDiscovered === 0 ? (
        <EmptyState hasRun={runs.length > 0} />
      ) : (
        <ProspectBoard
          cities={cities}
          city={city}
          categories={categories}
          shown={rows.length}
          matching={matching}
          maxRows={MAX_ROWS}
          uncheckedWebsites={unchecked}
          status={status}
          web={web}
          search={search}
          withPhoneOnly={withPhoneOnly}
          includeArchived={includeArchived}
          openId={params.open ?? null}
        />
      )}
    </main>
  );
}

/* -------------------------------------------------------------------------
 * URL parsing
 * ---------------------------------------------------------------------- */

function parseStatus(value: string | undefined): InstagramStatus | "all" {
  if (value && (INSTAGRAM_STATUSES as readonly string[]).includes(value)) {
    return value as InstagramStatus;
  }
  return "all";
}

function parseWebStatus(value: string | undefined): InstagramWebStatus | "all" {
  if (value && (INSTAGRAM_WEB_STATUSES as readonly string[]).includes(value)) {
    return value as InstagramWebStatus;
  }
  return "all";
}

/**
 * Which city tab is open.
 *
 * Falls back to the largest — which is what `listCityTabs` returns first —
 * rather than to "all cities", because the whole point of the tabs is that a
 * thousand businesses across four towns is not a list anyone works. A city named
 * in the URL that no longer has any matching rows also falls back, so a filter
 * that empties the current tab moves the operator somewhere with rows in it
 * instead of showing them an empty table.
 */
function pickCity(requested: string | undefined, available: string[]): string | null {
  if (requested && available.includes(requested)) return requested;
  return available[0] ?? null;
}

/**
 * Flattens a run row for the client component.
 *
 * Dates become ISO strings because they have to: a `Date` cannot cross the
 * server/client boundary, and the one place the client needs a timestamp — how
 * long a queued run has been waiting — is computed against the viewer's clock
 * anyway.
 */
function toRunView(run: InstagramScrapeRun): RunView {
  return {
    id: run.id,
    category: run.category,
    place: run.place,
    engine: run.engine,
    style: run.style,
    pages: run.pages,
    status: run.status,
    pagesDone: run.pagesDone,
    profilesSeen: run.profilesSeen,
    newProspects: run.newProspects,
    enrichedProspects: run.enrichedProspects,
    error: run.error,
    createdAt: run.createdAt.toISOString(),
    finishedAt: run.finishedAt?.toISOString() ?? null,
  };
}

/**
 * Flattens a batch for the client component.
 *
 * `categoryIds` and `localities` are `jsonb`, so they arrive as `unknown` and
 * are narrowed here rather than trusted. The column was written by this
 * application, but it was written by *some deploy* of it, and a panel that
 * throws while rendering a two-month-old batch is a worse outcome than one that
 * shows an empty list.
 */
function toBatchView(
  batch: InstagramScrapeBatch,
  current: InstagramScrapeRun | undefined,
): BatchView {
  return {
    id: batch.id,
    city: batch.city,
    status: batch.status,
    totalRuns: batch.totalRuns,
    finishedRuns: batch.finishedRuns,
    newProspects: batch.newProspects,
    profilesSeen: batch.profilesSeen,
    pages: batch.pages,
    localities: stringList(batch.localities),
    categoryIds: stringList(batch.categoryIds),
    note: batch.note,
    createdAt: batch.createdAt.toISOString(),
    finishedAt: batch.finishedAt?.toISOString() ?? null,
    current: current
      ? {
          category: current.category,
          searchTerm: current.searchTerm,
          locality: current.locality,
        }
      : null,
  };
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/**
 * Shown before the first prospect exists.
 *
 * Deliberately thin now that the form above can start a search — the panel is
 * the answer to "how do I get some?", and repeating it here would give the
 * operator two places to look for one action. It says only what the panel
 * cannot: that the worker has to be running, and that the same search is
 * available from a terminal for anyone who prefers one.
 */
function EmptyState({ hasRun }: { hasRun: boolean }): React.JSX.Element {
  return (
    <div className="rounded-lg border border-dashed border-border px-6 py-12 text-center">
      <p className="text-sm text-muted-foreground">
        {hasRun ? "No prospects stored yet." : "No prospects yet."}
      </p>
      <p className="mx-auto mt-3 max-w-prose text-xs text-muted-foreground">
        Use <strong className="font-medium text-foreground">Find prospects</strong> above.
        The search runs on the machine where your worker is running — if nothing happens,
        check that it is started.
      </p>
      <p className="mx-auto mt-3 max-w-prose text-xs text-muted-foreground">
        The same search is available from a terminal, which does not need the worker:
      </p>
      <pre className="mx-auto mt-3 w-fit max-w-full overflow-x-auto rounded-md bg-muted px-4 py-3 text-left font-mono text-xs">
        npm run scrape:instagram:prod -- &quot;cleaning services&quot; &quot;California&quot; 3
      </pre>
    </div>
  );
}
