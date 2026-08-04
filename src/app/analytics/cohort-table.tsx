import Link from "next/link";

import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { AnalyticsWindow } from "@/server/analytics/window";
import type { CohortRow } from "@/server/db/queries/attribution";
import { drillHref } from "@/server/leads/filters";

/**
 * Weekly cohorts — `PLAN.md` §8 Phase 9's "weekly cohort view".
 *
 * A lead belongs to the week it was *first* contacted and stays there. So a
 * reply to a follow-up sent three weeks later still counts for the week that
 * conversation started, and the row for a given week keeps filling in as its
 * sequence plays out.
 *
 * That is what makes "our reply rate is sliding" visible. The alternative —
 * dating each result by the week it happened — smears every cohort's outcomes
 * across the weeks its follow-ups happened to land in, and the trend
 * disappears into the smear.
 *
 * The most recent row is always incomplete: its follow-ups have not been sent
 * yet. The table says so rather than letting the operator read a half-finished
 * week as a collapse.
 */
export function CohortTable({
  rows,
  window,
  weeks,
}: {
  rows: CohortRow[];
  window: AnalyticsWindow;
  weeks: number;
}): React.JSX.Element {
  return (
    <section aria-label="Weekly cohorts" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-baseline gap-x-3">
        <h2 className="text-sm font-semibold">Weekly cohorts</h2>
        <p className="text-xs text-muted-foreground">
          Leads grouped by the week they were first contacted, and what has become of
          them since. The last {weeks} weeks — this table ignores the date filter&rsquo;s
          start so a trend is always visible.
        </p>
      </div>

      {rows.length === 0 ? (
        <p className="rounded-md border border-dashed border-border px-3 py-2 text-xs text-muted-foreground">
          No cohorts yet. The first week you send to someone new starts one.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Week of</TableHead>
                <TableHead className="text-right">New leads</TableHead>
                <TableHead className="text-right">Sends</TableHead>
                <TableHead className="text-right">Replied</TableHead>
                <TableHead className="text-right">Reply rate</TableHead>
                <TableHead className="text-right">Positive</TableHead>
                <TableHead className="text-right">Meetings</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row, index) => (
                <TableRow key={row.cohortWeek}>
                  <TableCell className="font-mono text-xs tabular-nums">
                    {row.cohortWeek}
                    {index === 0 ? (
                      <span className="ml-2 font-sans text-muted-foreground">
                        still running
                      </span>
                    ) : null}
                  </TableCell>
                  <TableCell className="text-right font-mono text-xs tabular-nums">
                    {row.cohortSize.toLocaleString()}
                  </TableCell>
                  <TableCell className="text-right font-mono text-xs tabular-nums">
                    {row.sends.toLocaleString()}
                  </TableCell>
                  <Cell value={row.replied} href={cohortHref(row, "replied", window)} />
                  <Rate numerator={row.replied} denominator={row.leads} />
                  <Cell
                    value={row.positive}
                    href={cohortHref(row, "positive", window)}
                    emphasis
                  />
                  <Cell
                    value={row.meetings}
                    href={cohortHref(row, "meeting", window)}
                    emphasis
                  />
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </section>
  );
}

/**
 * A cohort's drill link.
 *
 * The bounds are the cohort's own week, not the page's range — that is the
 * whole point of a cohort row, and reusing the page range would return the same
 * list for every row in the table.
 *
 * It is an approximation in one direction: the drill filters on *sends* in that
 * week, while the cohort row includes follow-ups sent later to leads first
 * reached in it. The list is therefore the same people for every row whose
 * sequence finished inside a week, and a subset for the rest. Stated here
 * because it is the one place on the page where the number and the list can
 * differ, and `docs/metrics.md` says so too.
 */
function cohortHref(
  row: CohortRow,
  metric: "replied" | "positive" | "meeting",
  window: AnalyticsWindow,
): string {
  const end = new Date(new Date(`${row.cohortWeek}T00:00:00Z`).getTime() + 6 * 86_400_000)
    .toISOString()
    .slice(0, 10);

  return drillHref({
    metric,
    campaignId: window.campaign,
    from: row.cohortWeek,
    to: end,
    tag: window.tag,
  });
}

function Cell({
  value,
  href,
  emphasis = false,
}: {
  value: number;
  href: string;
  emphasis?: boolean;
}): React.JSX.Element {
  return (
    <TableCell className="text-right font-mono text-xs tabular-nums">
      {value === 0 ? (
        <span className="text-muted-foreground">0</span>
      ) : (
        <Link
          href={href}
          className={
            emphasis
              ? "font-semibold underline decoration-dotted underline-offset-4 hover:text-primary"
              : "underline decoration-dotted underline-offset-4 hover:text-primary"
          }
        >
          {value.toLocaleString()}
        </Link>
      )}
    </TableCell>
  );
}

function Rate({
  numerator,
  denominator,
}: {
  numerator: number;
  denominator: number;
}): React.JSX.Element {
  return (
    <TableCell className="text-right font-mono text-xs text-muted-foreground tabular-nums">
      {denominator === 0 ? "—" : `${((numerator / denominator) * 100).toFixed(1)}%`}
    </TableCell>
  );
}
