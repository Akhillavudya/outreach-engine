import Link from "next/link";
import { redirect } from "next/navigation";

import { Button } from "@/components/ui/button";
import { getSession } from "@/server/auth";
import { listCampaigns, type CampaignSummary } from "@/server/db/queries/campaigns";

export const metadata = { title: "Campaigns" };

/**
 * The campaign list — `PLAN.md` §7's density rules.
 *
 * Every column here is a number the operator would otherwise have to open the
 * campaign to find. The status glyph is paired with a word rather than standing
 * alone, per §7: "never colour alone, always colour plus a glyph or label."
 */
export default async function CampaignsPage(): Promise<React.JSX.Element> {
  const session = await getSession();
  if (!session?.user?.workspaceId) redirect("/login");

  const campaigns = await listCampaigns(session.user.workspaceId);

  return (
    <main className="mx-auto flex w-full max-w-[110rem] flex-1 flex-col gap-4 px-4 py-6 sm:px-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h1 className="text-lg font-semibold tracking-tight">Campaigns</h1>
          <p className="max-w-prose text-sm text-muted-foreground">
            A campaign is an ordered sequence of steps. Enrol a lead and the worker walks
            them through it — one step per delay, stopping the moment they reply.
          </p>
        </div>
        <Button render={<Link href="/campaigns/new">New campaign</Link>} />
      </header>

      {campaigns.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border px-6 py-16 text-center">
          <p className="mx-auto max-w-prose text-sm text-muted-foreground">
            No campaigns yet. A new one arrives with four steps at 0, 3, 7 and 14 days —
            rewrite them, choose a mailbox, then activate it.
          </p>
          <Link
            href="/campaigns/new"
            className="mt-3 inline-block font-mono text-xs text-primary underline-offset-4 hover:underline"
          >
            Create the first one →
          </Link>
        </div>
      ) : (
        <CampaignTable campaigns={campaigns} />
      )}
    </main>
  );
}

function CampaignTable({
  campaigns,
}: {
  campaigns: CampaignSummary[];
}): React.JSX.Element {
  return (
    <div className="overflow-x-auto rounded-lg border border-border">
      <table className="w-full min-w-[56rem] border-collapse text-sm">
        <caption className="sr-only">
          Campaigns with their step count, mailbox, enrolment counts and sends
        </caption>
        <thead>
          <tr className="border-b border-border bg-muted/40 text-left text-xs text-muted-foreground">
            <th scope="col" className="px-3 py-2 font-medium">
              Campaign
            </th>
            <th scope="col" className="px-3 py-2 font-medium">
              Status
            </th>
            <th scope="col" className="px-3 py-2 text-right font-medium">
              Steps
            </th>
            <th scope="col" className="px-3 py-2 font-medium">
              Mailbox
            </th>
            <th scope="col" className="px-3 py-2 text-right font-medium">
              Running
            </th>
            <th scope="col" className="px-3 py-2 text-right font-medium">
              Done
            </th>
            <th scope="col" className="px-3 py-2 text-right font-medium">
              Stopped
            </th>
            <th scope="col" className="px-3 py-2 text-right font-medium">
              Sent
            </th>
          </tr>
        </thead>
        <tbody>
          {campaigns.map((campaign) => (
            <tr key={campaign.id} className="border-b border-border/60 last:border-0">
              <th scope="row" className="px-3 py-1.5 text-left font-normal">
                <Link
                  href={`/campaigns/${campaign.id}`}
                  className="underline-offset-4 hover:underline"
                >
                  {campaign.name}
                </Link>
              </th>
              <td className="px-3 py-1.5">
                <StatusCell status={campaign.status} />
              </td>
              <td className="px-3 py-1.5 text-right font-mono tabular-nums">
                {campaign.stepCount}
              </td>
              <td className="px-3 py-1.5 font-mono text-xs break-all">
                {campaign.mailboxEmail ?? (
                  <span className="text-muted-foreground">none chosen</span>
                )}
              </td>
              <td className="px-3 py-1.5 text-right font-mono tabular-nums">
                {campaign.activeCount}
                {campaign.pausedCount > 0 ? (
                  <span className="text-muted-foreground"> +{campaign.pausedCount}⏸</span>
                ) : null}
              </td>
              <td className="px-3 py-1.5 text-right font-mono tabular-nums">
                {campaign.completedCount}
              </td>
              <td className="px-3 py-1.5 text-right font-mono tabular-nums">
                {campaign.stoppedCount}
              </td>
              <td className="px-3 py-1.5 text-right font-mono tabular-nums">
                {campaign.sentCount}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** §7: colour is never the only signal — every status carries a glyph and a word. */
const STATUS_STYLE: Record<CampaignSummary["status"], { glyph: string; className: string }> =
  {
    draft: { glyph: "○", className: "text-muted-foreground" },
    active: { glyph: "●", className: "text-primary" },
    paused: { glyph: "⏸", className: "text-amber-600 dark:text-amber-500" },
    archived: { glyph: "▣", className: "text-muted-foreground" },
  };

export function StatusCell({
  status,
}: {
  status: CampaignSummary["status"];
}): React.JSX.Element {
  const style = STATUS_STYLE[status];
  return (
    <span className={`inline-flex items-center gap-1.5 text-xs ${style.className}`}>
      <span aria-hidden="true" className="font-mono">
        {style.glyph}
      </span>
      {status}
    </span>
  );
}
