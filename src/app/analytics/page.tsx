import Link from "next/link";
import { redirect } from "next/navigation";

import {
  analyticsSearchParams,
  parseAnalyticsWindow,
  resolveRange,
  type AnalyticsWindow,
  type RawSearchParams,
  type ResolvedRange,
} from "@/server/analytics/window";
import { getSession } from "@/server/auth";
import {
  campaignOptions,
  funnel,
  headlineMetrics,
  rollupFreshness,
  segmentOptions,
} from "@/server/db/queries/analytics";
import {
  campaignBreakdown,
  hasFacts,
  stepBreakdown,
  weeklyCohorts,
  COHORT_WEEKS,
} from "@/server/db/queries/attribution";
import { drillHref } from "@/server/leads/filters";

import { AnalyticsFilters } from "./filter-bar";
import { CohortTable } from "./cohort-table";
import { Freshness } from "./freshness";
import { Funnel } from "./funnel";
import { StepTable } from "./step-table";

export const metadata = { title: "Analytics" };

/**
 * The results screen — `PLAN.md` §8 Phase 9.
 *
 * §7 fixes the order, and the order is the argument: **positive replies →
 * meetings booked → reply rate → sends → leads**, with open rate last and
 * muted. It puts the outcomes the operator actually wants at the top and the
 * activity metrics — which are easy to move and mean nothing on their own —
 * below them. A page that led with "sends this week" would be a page that
 * rewarded sending more.
 *
 * §10 is what the lower half is for: "tells them on Friday exactly which
 * sequence step produced this week's meetings." That is the step table, and the
 * rest of the page exists to give it context.
 *
 * Every number is a link to the leads behind it (`DECISIONS.md` D46) and is
 * reproduced by a documented query in `docs/metrics.md`.
 */
export default async function AnalyticsPage({
  searchParams,
}: {
  searchParams: Promise<RawSearchParams>;
}): Promise<React.JSX.Element> {
  const session = await getSession();
  if (!session?.user?.workspaceId) redirect("/login");

  const workspaceId = session.user.workspaceId;
  const window = parseAnalyticsWindow(await searchParams);
  const now = new Date();
  const range = resolveRange(window, now);

  const [headline, stages, steps, byCampaign, cohorts, freshness, campaigns, tags, any] =
    await Promise.all([
      headlineMetrics(workspaceId, window, range),
      funnel(workspaceId, window, range),
      stepBreakdown(workspaceId, window, range),
      campaignBreakdown(workspaceId, window, range),
      weeklyCohorts(workspaceId, window, range, now),
      rollupFreshness(),
      campaignOptions(workspaceId),
      segmentOptions(workspaceId),
      hasFacts(workspaceId),
    ]);

  const search = analyticsSearchParams(window).toString();
  const exportHref = `/api/analytics/export${search ? `?${search}` : ""}`;

  return (
    <main className="mx-auto flex w-full max-w-[110rem] flex-1 flex-col gap-6 px-4 py-6 sm:px-6">
      <header className="flex flex-col gap-1">
        <h1 className="text-lg font-semibold tracking-tight">Analytics</h1>
        <p className="max-w-prose text-sm text-muted-foreground">
          Every figure here is a link to the people behind it, and every one is defined by
          a query in <code className="font-mono text-xs">docs/metrics.md</code>.
        </p>
      </header>

      <AnalyticsFilters
        window={window}
        range={range}
        campaigns={campaigns}
        tags={tags}
        exportHref={exportHref}
      />

      {any ? null : <NothingSentYet />}

      <Headline headline={headline} window={window} range={range} />

      <Funnel stages={stages} window={window} range={range} />

      <StepTable steps={steps} campaigns={byCampaign} window={window} range={range} />

      <CohortTable rows={cohorts} window={window} weeks={COHORT_WEEKS} />

      <Freshness freshness={freshness} />
    </main>
  );
}

/**
 * The empty state — §7: "Empty states are instructions, not illustrations."
 *
 * Distinct from a rollup that has not run. Both render as zeros and only one of
 * them is something the operator can act on, so they must not share wording.
 */
function NothingSentYet(): React.JSX.Element {
  return (
    <p className="rounded-lg border border-dashed border-border px-4 py-3 text-sm text-muted-foreground">
      Nothing has been sent yet, so there is nothing to measure.{" "}
      <Link href="/campaigns" className="text-primary underline underline-offset-2">
        Start a campaign
      </Link>{" "}
      and this page fills in as the first messages go out.
    </p>
  );
}

/**
 * §7's headline row, in §7's order.
 *
 * Deliberately not four pastel stat cards: §7 rejects that look by name. These
 * are a dense mono row with hairline rules, closer to a terminal's status line
 * — the numbers are the design.
 */
function Headline({
  headline,
  window,
  range,
}: {
  headline: HeadlineProps;
  window: AnalyticsWindow;
  range: ResolvedRange;
}): React.JSX.Element {
  const drill = (metric: Parameters<typeof drillHref>[0]["metric"], by?: "replied") =>
    drillHref({
      metric,
      by,
      campaignId: window.campaign,
      from: range.since,
      to: range.until,
      tag: window.tag,
    });

  const replyRate =
    headline.leadsContacted === 0
      ? null
      : headline.leadsReplied / headline.leadsContacted;

  return (
    <section
      aria-label="Headline"
      className="grid grid-cols-2 gap-px overflow-hidden rounded-md border border-border bg-border sm:grid-cols-3 lg:grid-cols-6"
    >
      <Stat
        label="Positive replies"
        value={headline.positiveReplies.toLocaleString()}
        hint="arrived in range"
        href={drill("positive", "replied")}
        emphasis
      />
      <Stat
        label="Meetings booked"
        value={headline.meetings.toLocaleString()}
        hint="cancellations excluded"
        // Counted on `meetings`, which includes bookings with no preceding send
        // — so it drills to the meetings list, where every one of them appears.
        // The funnel's meeting row is the send-attributed number and drills to
        // a lead list that matches it exactly.
        href="/meetings"
        emphasis
      />
      <Stat
        label="Reply rate"
        value={replyRate === null ? "—" : `${(replyRate * 100).toFixed(1)}%`}
        hint={`${headline.leadsReplied.toLocaleString()} of ${headline.leadsContacted.toLocaleString()} contacted`}
        href={drill("replied")}
      />
      <Stat
        label="Sends"
        value={headline.sends.toLocaleString()}
        hint={`${headline.leadsContacted.toLocaleString()} people`}
        href={drill("contacted")}
      />
      <Stat
        label="Leads added"
        value={headline.leadsAdded.toLocaleString()}
        hint="imported or created"
        href={`/leads?since=${range.since ?? ""}&until=${range.until ?? ""}`}
      />
      <OpenRate headline={headline} />
    </section>
  );
}

interface HeadlineProps {
  positiveReplies: number;
  replies: number;
  meetings: number;
  sends: number;
  leadsContacted: number;
  leadsReplied: number;
  leadsAdded: number;
  trackableSends: number;
  openedSends: number;
}

/**
 * §7: "Open rate appears last, in muted text, labelled as unreliable due to
 * mail privacy protection."
 *
 * And it says how much of the range it could even see. §3.2 makes tracking
 * opt-in per campaign and off by default, so for most workspaces the honest
 * answer is "not tracked" — not "0%", which reads as "nobody opened anything"
 * (`DECISIONS.md` D47).
 */
function OpenRate({ headline }: { headline: HeadlineProps }): React.JSX.Element {
  const tracked = headline.trackableSends > 0;
  const rate = tracked ? headline.openedSends / headline.trackableSends : null;

  return (
    <div className="flex flex-col gap-1 bg-background px-3 py-2">
      <span className="text-[11px] tracking-wide text-muted-foreground uppercase">
        Open rate
      </span>
      <span className="font-mono text-lg text-muted-foreground tabular-nums">
        {rate === null ? "not tracked" : `${(rate * 100).toFixed(1)}%`}
      </span>
      <span className="text-[11px] text-muted-foreground">
        {rate === null
          ? "no campaign in range has open tracking on"
          : `${headline.openedSends.toLocaleString()} of ${headline.trackableSends.toLocaleString()} trackable · unreliable, mail privacy protection hides most opens`}
      </span>
    </div>
  );
}

function Stat({
  label,
  value,
  hint,
  href,
  emphasis = false,
}: {
  label: string;
  value: string;
  hint: string;
  href: string;
  emphasis?: boolean;
}): React.JSX.Element {
  return (
    <Link
      href={href}
      className="flex flex-col gap-1 bg-background px-3 py-2 transition-colors hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
    >
      <span className="text-[11px] tracking-wide text-muted-foreground uppercase">
        {label}
      </span>
      <span
        className={
          emphasis
            ? "font-mono text-lg font-semibold text-foreground tabular-nums"
            : "font-mono text-lg text-foreground tabular-nums"
        }
      >
        {value}
      </span>
      <span className="text-[11px] text-muted-foreground">{hint}</span>
    </Link>
  );
}
