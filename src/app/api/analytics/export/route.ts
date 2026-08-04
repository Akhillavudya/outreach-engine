import { NextResponse } from "next/server";

import {
  parseAnalyticsWindow,
  resolveRange,
  type RawSearchParams,
} from "@/server/analytics/window";
import { getSession } from "@/server/auth";
import { funnel, headlineMetrics } from "@/server/db/queries/analytics";
import {
  campaignBreakdown,
  stepBreakdown,
  weeklyCohorts,
} from "@/server/db/queries/attribution";
import { toCsv } from "@/server/leads/csv/parse";

/**
 * The analytics CSV — `PLAN.md` §8 Phase 9's "CSV export".
 *
 * §2 confines route handlers to webhooks, the tracking pixel and unsubscribe;
 * this is the same sanctioned exception as the import error report
 * (`DECISIONS.md` D12). A file download needs `Content-Disposition`, and a
 * Server Action returns a value to React, not a response.
 *
 * **It calls the same functions the page does.** Not a similar query, not a
 * re-derivation — the identical `headlineMetrics`, `funnel`, `stepBreakdown`,
 * `campaignBreakdown` and `weeklyCohorts` calls, with the window parsed by the
 * same parser from the same parameters. A spreadsheet that disagreed with the
 * screen it was exported from would make both untrustworthy, and the only
 * reliable way to prevent that is to have one implementation.
 *
 * One file with five labelled sections rather than five downloads: the operator
 * is taking this to a spreadsheet to look at everything at once, and five files
 * would make them do the joining by hand.
 */
export async function GET(request: Request): Promise<Response> {
  const session = await getSession();
  if (!session?.user?.workspaceId) {
    return NextResponse.json({ error: "Not signed in." }, { status: 401 });
  }

  const workspaceId = session.user.workspaceId;
  const url = new URL(request.url);
  const params: RawSearchParams = Object.fromEntries(url.searchParams.entries());
  const window = parseAnalyticsWindow(params);
  const now = new Date();
  const range = resolveRange(window, now);

  const [headline, stages, steps, campaigns, cohorts] = await Promise.all([
    headlineMetrics(workspaceId, window, range),
    funnel(workspaceId, window, range),
    stepBreakdown(workspaceId, window, range),
    campaignBreakdown(workspaceId, window, range),
    weeklyCohorts(workspaceId, window, range, now),
  ]);

  const replyRate =
    headline.leadsContacted === 0
      ? ""
      : (headline.leadsReplied / headline.leadsContacted).toFixed(4);
  const openRate =
    headline.trackableSends === 0
      ? "not tracked"
      : (headline.openedSends / headline.trackableSends).toFixed(4);

  const table: string[][] = [
    ["Outreach analytics"],
    ["Range", range.since ?? "beginning", range.until ?? now.toISOString().slice(0, 10)],
    ["Campaign filter", window.campaign ?? "all"],
    ["Segment filter", window.tag.length === 0 ? "none" : window.tag.join(" ")],
    ["Generated", now.toISOString()],
    [],

    ["Headline", "value", "note"],
    [
      "Positive replies",
      String(headline.positiveReplies),
      "replies that arrived in range and were classified positive",
    ],
    ["Replies", String(headline.replies), "countable replies that arrived in range"],
    [
      "Meetings booked",
      String(headline.meetings),
      "bookings created in range, cancellations excluded",
    ],
    ["Reply rate", replyRate, "leads that replied ÷ leads contacted, send-anchored"],
    ["Sends", String(headline.sends), "messages sent in range"],
    ["Leads contacted", String(headline.leadsContacted), "distinct people sent to"],
    ["Leads added", String(headline.leadsAdded), "leads created in range"],
    [
      "Open rate",
      openRate,
      "unreliable — mail privacy protection hides most opens, and tracking is opt-in per campaign",
    ],
    [
      "Trackable sends",
      String(headline.trackableSends),
      "sends whose campaign tracks opens",
    ],
    [],

    ["Funnel (people, send-anchored)", "leads", "share of contacted"],
    ...stages.map((stage) => [
      stage.label,
      String(stage.leads),
      stage.shareOfContacted === null ? "" : stage.shareOfContacted.toFixed(4),
    ]),
    [],

    [
      "By step",
      "campaign",
      "step",
      "channel",
      "sends",
      "people",
      "replied",
      "positive",
      "meetings",
      "bounced",
    ],
    ...steps.map((step) => [
      "",
      step.campaignName ?? "(no campaign)",
      // 1-based, matching the sequence builder and the screen.
      step.stepIndex === null ? "" : String(step.stepIndex + 1),
      step.channel ?? "",
      String(step.sends),
      String(step.leads),
      String(step.replied),
      String(step.positive),
      String(step.meetings),
      String(step.bounced),
    ]),
    [],

    [
      "By campaign",
      "campaign",
      "status",
      "sends",
      "people",
      "replied",
      "positive",
      "meetings",
      "bounced",
    ],
    ...campaigns.map((row) => [
      "",
      row.campaignName ?? "(no campaign)",
      row.status ?? "",
      String(row.sends),
      String(row.leads),
      String(row.replied),
      String(row.positive),
      String(row.meetings),
      String(row.bounced),
    ]),
    [],

    [
      "Weekly cohorts",
      "week of",
      "new leads",
      "sends",
      "replied",
      "positive",
      "meetings",
    ],
    ...cohorts.map((row) => [
      "",
      row.cohortWeek,
      String(row.cohortSize),
      String(row.sends),
      String(row.replied),
      String(row.positive),
      String(row.meetings),
    ]),
  ];

  // The BOM is not decoration: without it Excel opens a UTF-8 CSV as the local
  // codepage and mangles every non-ASCII campaign name in the file.
  const body = `﻿${toCsv(table)}`;
  const stamp = now.toISOString().slice(0, 10);

  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="outreach-analytics-${stamp}.csv"`,
      // Workspace figures. They must not sit in a shared cache.
      "Cache-Control": "no-store, private",
    },
  });
}
