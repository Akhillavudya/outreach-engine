import { desc } from "drizzle-orm";
import Link from "next/link";
import { redirect } from "next/navigation";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { getSession } from "@/server/auth";
import { scopedDb } from "@/server/db/scoped";
import { listSources } from "@/server/leads/sources/registry";

export const metadata = { title: "Leads" };

/**
 * The ingestion hub.
 *
 * Deliberately not the lead table — that is Phase 3, and `PLAN.md` §0 rule 2
 * says to build only the phase in hand. What this page shows is what Phase 2
 * actually produced: the ways leads get in, and what the last few imports did.
 *
 * §7: "Empty states are instructions, not illustrations."
 */
export default async function LeadsPage(): Promise<React.JSX.Element> {
  const session = await getSession();
  if (!session?.user?.workspaceId || !session.user.id) redirect("/login");

  const data = scopedDb(session.user.workspaceId, { userId: session.user.id });
  const [leadCount, recentImports] = await Promise.all([
    data.leads.count(),
    data.imports.findMany({ orderBy: (t) => desc(t.createdAt), limit: 8 }),
  ]);

  const sources = listSources();

  return (
    <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-8 px-6 py-12">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-2">
          <h1 className="text-2xl font-semibold tracking-tight">Leads</h1>
          <p className="text-sm text-muted-foreground">
            <span className="font-mono text-foreground tabular-nums">{leadCount}</span> in
            this workspace.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button render={<Link href="/leads/import" />}>Import a CSV</Button>
          <Button variant="outline" render={<Link href="/leads/new" />}>
            Add one by hand
          </Button>
        </div>
      </header>

      {leadCount === 0 ? (
        <p className="max-w-prose text-sm text-muted-foreground">
          No leads yet. Import a CSV or add one manually — nothing is seeded for you,
          because prospects in a database eventually get emailed.
        </p>
      ) : null}

      <Separator />

      <section aria-labelledby="sources" className="flex flex-col gap-3">
        <h2 id="sources" className="text-sm font-medium tracking-tight">
          Where leads can come from
        </h2>
        <ul className="flex flex-col">
          {sources.map((source) => (
            <li
              key={source.id}
              className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-border/60 py-2.5 last:border-b-0"
            >
              <span className="w-24 shrink-0 font-mono text-xs">{source.id}</span>
              <span className="flex-1 text-sm">{source.description}</span>
              {source.configured ? (
                <Badge variant="outline">
                  <span className="text-positive" aria-hidden="true">
                    ✓
                  </span>
                  &nbsp;ready
                </Badge>
              ) : (
                <Badge variant="outline" title={source.reason}>
                  <span className="text-warning" aria-hidden="true">
                    ·
                  </span>
                  &nbsp;not configured
                </Badge>
              )}
            </li>
          ))}
        </ul>
        {sources.some((source) => !source.configured) ? (
          <p className="text-xs text-muted-foreground">
            {sources.find((source) => !source.configured)?.reason}
          </p>
        ) : null}
      </section>

      <Separator />

      <section aria-labelledby="imports" className="flex flex-col gap-3">
        <h2 id="imports" className="text-sm font-medium tracking-tight">
          Recent imports
        </h2>
        {recentImports.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Nothing imported yet.{" "}
            <Link
              href="/leads/import"
              className="text-primary underline-offset-4 hover:underline"
            >
              Import a CSV
            </Link>
            .
          </p>
        ) : (
          <ul className="flex flex-col">
            {recentImports.map((row) => (
              <li
                key={row.id}
                className="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-b border-border/60 py-2.5 last:border-b-0"
              >
                <Link
                  href={`/leads/import/${row.id}`}
                  className="flex-1 truncate font-mono text-sm text-primary underline-offset-4 hover:underline"
                >
                  {row.filename}
                </Link>
                <span className="font-mono text-xs text-positive tabular-nums">
                  +{row.createdCount}
                </span>
                <span className="font-mono text-xs text-muted-foreground tabular-nums">
                  ={row.duplicateCount}
                </span>
                {row.errorCount > 0 ? (
                  <span className="font-mono text-xs text-destructive tabular-nums">
                    ×{row.errorCount}
                  </span>
                ) : null}
                <span className="w-20 text-right text-xs text-muted-foreground">
                  {row.status}
                </span>
              </li>
            ))}
          </ul>
        )}
        <p className="text-xs text-muted-foreground">
          <span className="font-mono">+</span> created&nbsp;&nbsp;
          <span className="font-mono">=</span> duplicate&nbsp;&nbsp;
          <span className="font-mono">×</span> rejected
        </p>
      </section>
    </main>
  );
}
