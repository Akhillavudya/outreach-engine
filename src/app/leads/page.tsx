import Link from "next/link";
import { redirect } from "next/navigation";

import { Button } from "@/components/ui/button";
import { getSession } from "@/server/auth";
import { scopedDb } from "@/server/db/scoped";
import {
  METRIC_LABELS,
  isDrilled,
  parseLeadQuery,
  type LeadQuery,
  type RawSearchParams,
} from "@/server/leads/filters";
import { getGridContext, listLeadFacets, listLeads } from "@/server/leads/query";
import { listSavedViews } from "@/server/leads/views";

import { LeadGrid } from "./lead-grid";

export const metadata = { title: "Leads" };

/**
 * The lead database — `PLAN.md` §8 Phase 3.
 *
 * A Server Component that reads the filter out of the URL and hands the grid
 * the rows it asked for. The client half owns selection, the cursor and the
 * drawer; it never fetches rows, because the URL already describes them and a
 * navigation is the refetch.
 *
 * `searchParams` makes this route dynamic, which is correct: a lead table is
 * per-operator, changes on every import, and must never be served from a cache
 * shared with another workspace.
 */
export default async function LeadsPage({
  searchParams,
}: {
  searchParams: Promise<RawSearchParams>;
}): Promise<React.JSX.Element> {
  const session = await getSession();
  if (!session?.user?.workspaceId || !session.user.id) redirect("/login");

  const data = scopedDb(session.user.workspaceId, { userId: session.user.id });
  const query = parseLeadQuery(await searchParams);

  // Four independent reads. Issued together because the page cannot render
  // until all four are in, so serialising them would add three round trips to
  // the number the Definition of Done is measured against.
  const [page, facets, views, context] = await Promise.all([
    listLeads(data, query),
    listLeadFacets(data, query),
    listSavedViews(data),
    getGridContext(data),
  ]);

  return (
    <main className="mx-auto flex w-full max-w-[110rem] flex-1 flex-col gap-4 px-4 py-6 sm:px-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="text-xl font-semibold tracking-tight">Leads</h1>
          <p className="text-xs text-muted-foreground">
            <span className="font-mono text-foreground tabular-nums">
              {facets.totalLeads.toLocaleString()}
            </span>{" "}
            in this workspace.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" nativeButton={false} render={<Link href="/leads/import" />}>
            Import a CSV
          </Button>
          <Button
            variant="outline"
            size="sm"
            nativeButton={false}
            render={<Link href="/leads/new" />}
          >
            Add one by hand
          </Button>
        </div>
      </header>

      {isDrilled(query) ? (
        <DrillNotice query={query} total={page.total} campaigns={context.campaigns} />
      ) : null}

      <LeadGrid
        page={page}
        query={query}
        facets={facets}
        views={views}
        context={context}
      />
    </main>
  );
}

/**
 * Why this grid is showing what it is showing — §8 Phase 9's drill-through.
 *
 * A drilled grid is indistinguishable from a filtered one, and the operator
 * arrived here by clicking a figure on another page. Without this they would
 * have to remember which figure, and the only route back would be the browser's
 * back button. So the banner restates the number in words and offers both exits:
 * back to the chart, or out to the unfiltered list.
 */
function DrillNotice({
  query,
  total,
  campaigns,
}: {
  query: LeadQuery;
  total: number;
  campaigns: { id: string; name: string }[];
}): React.JSX.Element {
  const campaign = campaigns.find((row) => row.id === query.campaign);
  const parts: string[] = [];

  if (query.campaign) parts.push(campaign ? campaign.name : "one campaign");
  // Steps are 0-based in the database and 1-based to everyone else. The
  // operator's sequence builder calls the opener "step 1".
  if (query.step !== null) parts.push(`step ${query.step + 1}`);
  if (query.from || query.to) {
    const verb = query.by === "replied" ? "replied" : "sent";
    parts.push(
      query.from && query.to
        ? `${verb} ${query.from} to ${query.to}`
        : `${verb} ${query.from ? `from ${query.from}` : `up to ${query.to}`}`,
    );
  }

  return (
    <section
      aria-label="Why these leads"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs"
    >
      <span aria-hidden="true" className="font-mono text-muted-foreground">
        ↳
      </span>
      <p className="text-muted-foreground">
        <span className="font-mono text-foreground tabular-nums">
          {total.toLocaleString()}
        </span>{" "}
        {total === 1 ? "lead" : "leads"} that{" "}
        <span className="text-foreground">
          {METRIC_LABELS[query.metric ?? "contacted"]}
        </span>
        {parts.length > 0 ? ` — ${parts.join(", ")}` : null}.
      </p>
      <span className="ml-auto flex gap-3">
        <Link
          href="/analytics"
          className="underline underline-offset-2 hover:text-foreground"
        >
          Back to analytics
        </Link>
        <Link
          href="/leads"
          className="underline underline-offset-2 hover:text-foreground"
        >
          Show all leads
        </Link>
      </span>
    </section>
  );
}
