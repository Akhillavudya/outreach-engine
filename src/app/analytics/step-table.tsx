import Link from "next/link";

import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { AnalyticsWindow, ResolvedRange } from "@/server/analytics/window";
import type { CampaignRow, Measures, StepRow } from "@/server/db/queries/attribution";
import { drillHref, type LeadMetric } from "@/server/leads/filters";

/**
 * Which step earns the replies — `PLAN.md` §8 Phase 9, and §10's closing
 * sentence: the operator should be told "on Friday exactly which sequence step
 * produced this week's meetings".
 *
 * This is the table that answers it, and it is the reason the whole phase
 * exists. Everything else on the page is context for these rows.
 *
 * Send-anchored: a reply counts against the step whose message it answered, in
 * the range that message went out. Dating replies by arrival instead would
 * credit the opener for answers to a follow-up whenever the two straddled a
 * Monday — which is exactly the mistake this table exists to prevent.
 */
export function StepTable({
  steps,
  campaigns,
  window,
  range,
}: {
  steps: StepRow[];
  campaigns: CampaignRow[];
  window: AnalyticsWindow;
  range: ResolvedRange;
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-6">
      <section aria-label="By step" className="flex flex-col gap-2">
        <div className="flex flex-wrap items-baseline gap-x-3">
          <h2 className="text-sm font-semibold">By step</h2>
          <p className="text-xs text-muted-foreground">
            What each sequence step sent in this range, and what came back from it.
          </p>
        </div>

        {steps.length === 0 ? (
          <Empty />
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Campaign</TableHead>
                  <TableHead>Step</TableHead>
                  <TableHead className="text-right">Sends</TableHead>
                  <TableHead className="text-right">People</TableHead>
                  <TableHead className="text-right">Replied</TableHead>
                  <TableHead className="text-right">Reply rate</TableHead>
                  <TableHead className="text-right">Positive</TableHead>
                  <TableHead className="text-right">Meetings</TableHead>
                  <TableHead className="text-right">Bounced</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {steps.map((step) => (
                  <TableRow key={`${step.campaignId ?? "none"}:${step.stepIndex ?? "x"}`}>
                    <TableCell className="text-xs">
                      {step.campaignName ?? (
                        <span className="text-muted-foreground">No campaign</span>
                      )}
                    </TableCell>
                    <TableCell className="text-xs">
                      {/* 0-based in the database, 1-based to the operator — the
                          sequence builder calls the opener "step 1". */}
                      <span className="font-mono tabular-nums">
                        {step.stepIndex === null ? "—" : step.stepIndex + 1}
                      </span>
                      {step.subject ? (
                        <span className="ml-2 text-muted-foreground">
                          {truncate(step.subject)}
                        </span>
                      ) : null}
                      {step.channel && step.channel !== "email" ? (
                        <span className="ml-2 text-muted-foreground">
                          {step.channel.replace(/_/g, " ")}
                        </span>
                      ) : null}
                    </TableCell>
                    <Measure value={step.sends} />
                    <Cell
                      value={step.leads}
                      href={link("contacted", step, window, range)}
                    />
                    <Cell
                      value={step.replied}
                      href={link("replied", step, window, range)}
                    />
                    <Rate numerator={step.replied} denominator={step.leads} />
                    <Cell
                      value={step.positive}
                      href={link("positive", step, window, range)}
                      emphasis
                    />
                    <Cell
                      value={step.meetings}
                      href={link("meeting", step, window, range)}
                      emphasis
                    />
                    <Cell
                      value={step.bounced}
                      href={link("bounced", step, window, range)}
                    />
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </section>

      <section aria-label="By campaign" className="flex flex-col gap-2">
        <div className="flex flex-wrap items-baseline gap-x-3">
          <h2 className="text-sm font-semibold">By campaign</h2>
          <p className="text-xs text-muted-foreground">
            The same measures one level up, busiest first.
          </p>
        </div>

        {campaigns.length === 0 ? (
          <Empty />
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Campaign</TableHead>
                  <TableHead className="text-right">Sends</TableHead>
                  <TableHead className="text-right">People</TableHead>
                  <TableHead className="text-right">Replied</TableHead>
                  <TableHead className="text-right">Reply rate</TableHead>
                  <TableHead className="text-right">Positive</TableHead>
                  <TableHead className="text-right">Meetings</TableHead>
                  <TableHead className="text-right">Bounced</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {campaigns.map((row) => (
                  <TableRow key={row.campaignId ?? "none"}>
                    <TableCell className="text-xs">
                      {row.campaignName ?? (
                        <span className="text-muted-foreground">No campaign</span>
                      )}
                      {row.status && row.status !== "active" ? (
                        <span className="ml-2 text-muted-foreground">{row.status}</span>
                      ) : null}
                    </TableCell>
                    <Measure value={row.sends} />
                    <Cell
                      value={row.leads}
                      href={link("contacted", { ...row, stepIndex: null }, window, range)}
                    />
                    <Cell
                      value={row.replied}
                      href={link("replied", { ...row, stepIndex: null }, window, range)}
                    />
                    <Rate numerator={row.replied} denominator={row.leads} />
                    <Cell
                      value={row.positive}
                      href={link("positive", { ...row, stepIndex: null }, window, range)}
                      emphasis
                    />
                    <Cell
                      value={row.meetings}
                      href={link("meeting", { ...row, stepIndex: null }, window, range)}
                      emphasis
                    />
                    <Cell
                      value={row.bounced}
                      href={link("bounced", { ...row, stepIndex: null }, window, range)}
                    />
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </section>
    </div>
  );
}

function link(
  metric: LeadMetric,
  row: { campaignId: string | null; stepIndex: number | null },
  window: AnalyticsWindow,
  range: ResolvedRange,
): string {
  return drillHref({
    metric,
    campaignId: row.campaignId,
    stepIndex: row.stepIndex,
    from: range.since,
    to: range.until,
    tag: window.tag,
  });
}

/** A figure that drills. */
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
        // A zero has no leads behind it, so it is not a link. A link that lands
        // on an empty table is a small lie about there being something to see.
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

/** A figure that does not drill — sends are messages, and the grid lists people. */
function Measure({ value }: { value: number }): React.JSX.Element {
  return (
    <TableCell className="text-right font-mono text-xs tabular-nums">
      {value.toLocaleString()}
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

function Empty(): React.JSX.Element {
  return (
    <p className="rounded-md border border-dashed border-border px-3 py-2 text-xs text-muted-foreground">
      No sends in this range.
    </p>
  );
}

function truncate(value: string, max = 44): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** Re-exported so the CSV export and this table describe the same columns. */
export type { Measures };
