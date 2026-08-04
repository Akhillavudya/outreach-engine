import Link from "next/link";

import type { AnalyticsWindow, ResolvedRange } from "@/server/analytics/window";
import type { FunnelStage } from "@/server/db/queries/analytics";
import { drillHref, type LeadMetric } from "@/server/leads/filters";

/**
 * The funnel — `PLAN.md` §8 Phase 9's "materialised views for the funnel".
 *
 * A table with a bar behind each row rather than the tapering-trapezoid chart
 * this metric usually gets. §7 asks for "dense, fast, information-rich without
 * being decorative", and a funnel drawing carries exactly the same five numbers
 * as five rows while being impossible to read a value off, impossible to align
 * in columns, and impossible to click.
 *
 * Counted in **people, not messages** — a four-step sequence sends four times to
 * one prospect. Each row therefore drills to a lead list of exactly the size it
 * claims.
 */
export function Funnel({
  stages,
  window,
  range,
}: {
  stages: FunnelStage[];
  window: AnalyticsWindow;
  range: ResolvedRange;
}): React.JSX.Element {
  const contacted = stages[0]?.leads ?? 0;

  return (
    <section aria-label="Funnel" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-baseline gap-x-3">
        <h2 className="text-sm font-semibold">Funnel</h2>
        <p className="text-xs text-muted-foreground">
          Of the people contacted in this range, how far each got. Counted in people, not
          messages.
        </p>
      </div>

      {contacted === 0 ? (
        <p className="rounded-md border border-dashed border-border px-3 py-2 text-xs text-muted-foreground">
          Nothing was sent in this range. Widen the dates, or check that a campaign is
          active.
        </p>
      ) : (
        <ol className="flex flex-col overflow-hidden rounded-md border border-border">
          {stages.map((stage) => (
            <li key={stage.key} className="border-b border-border last:border-b-0">
              <Link
                href={drillHref({
                  metric: stage.key as LeadMetric,
                  campaignId: window.campaign,
                  from: range.since,
                  to: range.until,
                  tag: window.tag,
                })}
                className="relative flex items-center gap-3 px-3 py-2 transition-colors hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
              >
                {/* Behind the text, not instead of it: the bar gives the shape
                    at a glance and the figures stay exactly readable. */}
                <span
                  aria-hidden="true"
                  className="absolute inset-y-0 left-0 bg-secondary/60"
                  style={{
                    width: `${contacted === 0 ? 0 : (stage.leads / contacted) * 100}%`,
                  }}
                />
                <span className="relative flex-1 text-xs">{stage.label}</span>
                <span className="relative w-20 text-right font-mono text-xs tabular-nums">
                  {stage.leads.toLocaleString()}
                </span>
                <span className="relative w-16 text-right font-mono text-xs text-muted-foreground tabular-nums">
                  {stage.shareOfContacted === null
                    ? "—"
                    : `${(stage.shareOfContacted * 100).toFixed(1)}%`}
                </span>
              </Link>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
