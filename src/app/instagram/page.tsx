import { redirect } from "next/navigation";

import { getSession } from "@/server/auth";
import { scopedDb } from "@/server/db/scoped";
import { linksFor } from "@/server/instagram/links";
import {
  activeRun,
  countProspects,
  listProspects,
  listRuns,
  statusCounts,
  DEFAULT_PAGE_SIZE,
  INSTAGRAM_STATUSES,
  type InstagramScrapeRun,
  type InstagramStatus,
} from "@/server/instagram/repository";

import { ProspectList, type ProspectView } from "./prospect-list";
import { ScrapePanel, type RunView } from "./scrape-panel";

export const metadata = { title: "Instagram" };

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
 */

interface SearchParams {
  status?: string;
  q?: string;
  min?: string;
  page?: string;
}

function parseStatus(value: string | undefined): InstagramStatus | "all" {
  if (value && (INSTAGRAM_STATUSES as readonly string[]).includes(value)) {
    return value as InstagramStatus;
  }
  return "all";
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export default async function InstagramPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}): Promise<React.JSX.Element> {
  const session = await getSession();
  if (!session?.user?.workspaceId || !session.user.id) redirect("/login");

  const data = scopedDb(session.user.workspaceId, { userId: session.user.id });
  const params = await searchParams;

  const status = parseStatus(params.status);
  const search = params.q?.trim() ?? "";
  const minFollowers = parsePositiveInt(params.min, 0);
  const page = parsePositiveInt(params.page, 1);

  const filter = {
    status,
    ...(search ? { search } : {}),
    ...(minFollowers > 0 ? { minFollowers } : {}),
  };

  // Issued together: the page cannot render until all of them are in, so
  // serialising them would add round trips for nothing.
  const [prospects, total, counts, running, runs] = await Promise.all([
    listProspects(data, {
      ...filter,
      limit: DEFAULT_PAGE_SIZE,
      offset: (page - 1) * DEFAULT_PAGE_SIZE,
    }),
    countProspects(data, filter),
    statusCounts(data),
    activeRun(data),
    listRuns(data, 6),
  ]);

  const views: ProspectView[] = prospects.map((row) => ({
    id: row.id,
    handle: row.handle,
    displayName: row.displayName,
    bio: row.bio,
    followers: row.followers,
    websiteUrl: row.websiteUrl,
    category: row.category,
    place: row.place,
    sourceQuery: row.sourceQuery,
    status: row.status,
    draftBody: row.draftBody,
    sentBody: row.sentBody,
    sentAt: row.sentAt?.toISOString() ?? null,
    notes: row.notes,
    links: linksFor(row.handle),
  }));

  const totalDiscovered = Object.values(counts).reduce((sum, n) => sum + n, 0);

  return (
    <main className="mx-auto flex w-full max-w-[110rem] flex-1 flex-col gap-4 px-4 py-6 sm:px-6">
      <header className="flex flex-col gap-1">
        <h1 className="text-lg font-semibold tracking-tight">Instagram</h1>
        <p className="max-w-prose text-sm text-muted-foreground">
          Business accounts found through a search engine, kept entirely apart from the
          email pipeline. Draft a message, copy it, open the thread, send it yourself —
          then record it here. Instagram has no API that would let this app send for you.
        </p>
      </header>

      <ScrapePanel
        activeRun={running ? toRunView(running) : null}
        recentRuns={runs.map(toRunView)}
      />

      {totalDiscovered === 0 ? (
        <EmptyState hasRun={runs.length > 0} />
      ) : (
        <ProspectList
          prospects={views}
          counts={counts}
          total={total}
          page={page}
          pageSize={DEFAULT_PAGE_SIZE}
          status={status}
          search={search}
          minFollowers={minFollowers}
        />
      )}
    </main>
  );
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
