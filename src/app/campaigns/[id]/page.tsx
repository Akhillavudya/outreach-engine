import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import { getSession } from "@/server/auth";
import { activationBlocker, loadCampaignDetail } from "@/server/campaigns/campaign";
import {
  campaignEnrollmentCount,
  campaignEnrollments,
} from "@/server/db/queries/campaigns";
import { scopedDb } from "@/server/db/scoped";

import { CampaignSettings } from "./campaign-settings";
import { EnrolledList } from "./enrolled-list";
import { SequenceEditor } from "./sequence-editor";

export const metadata = { title: "Campaign" };

const PAGE_SIZE = 50;

/**
 * One campaign: its settings, its sequence, and who is in it.
 *
 * Three panels in that order because that is the order they are used — the
 * settings are set once, the sequence is edited until it works, and the
 * enrolled list is what the operator watches afterwards.
 */
export default async function CampaignPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ page?: string }>;
}): Promise<React.JSX.Element> {
  const session = await getSession();
  if (!session?.user?.workspaceId) redirect("/login");

  const { id } = await params;
  const { page } = await searchParams;

  const data = scopedDb(session.user.workspaceId, { userId: session.user.id ?? null });
  const detail = await loadCampaignDetail(data, id);
  if (!detail) notFound();

  const pageIndex = Math.max(0, Number(page ?? "0") || 0);
  const [enrolled, total, blocker] = await Promise.all([
    campaignEnrollments(session.user.workspaceId, id, {
      limit: PAGE_SIZE,
      offset: pageIndex * PAGE_SIZE,
    }),
    campaignEnrollmentCount(session.user.workspaceId, id),
    activationBlocker(data, detail.campaign),
  ]);

  const midFlight = enrolled.filter((row) => row.status === "active").length;

  return (
    <main className="mx-auto flex w-full max-w-[110rem] flex-1 flex-col gap-4 px-4 py-6 sm:px-6">
      <header className="flex flex-col gap-1">
        <Link
          href="/campaigns"
          className="font-mono text-xs text-muted-foreground underline-offset-4 hover:underline"
        >
          ← Campaigns
        </Link>
        <h1 className="text-lg font-semibold tracking-tight">{detail.campaign.name}</h1>
      </header>

      <CampaignSettings
        campaign={{
          id: detail.campaign.id,
          name: detail.campaign.name,
          status: detail.campaign.status,
          mailboxId: detail.campaign.mailboxId,
          dailyCap: detail.campaign.dailyCap,
          sendingDays: detail.campaign.sendingDays,
          windowStart: detail.campaign.windowStart,
          windowEnd: detail.campaign.windowEnd,
          stopOnReply: detail.campaign.stopOnReply,
          requireApproval: detail.campaign.requireApproval,
          trackOpens: detail.campaign.trackOpens,
        }}
        mailboxes={detail.mailboxes.map((mailbox) => ({
          id: mailbox.id,
          email: mailbox.email,
          status: mailbox.status,
          dailyCap: mailbox.dailyCap,
        }))}
        activationBlocker={blocker}
      />

      <SequenceEditor
        campaignId={detail.campaign.id}
        steps={detail.steps.map((step) => ({
          id: step.id,
          stepIndex: step.stepIndex,
          channel: step.channel,
          delayDays: step.delayDays,
          delayHours: step.delayHours,
          subjectTemplate: step.subjectTemplate,
          bodyTemplate: step.bodyTemplate,
          useAi: step.useAi,
          aiPromptId: step.aiPromptId,
        }))}
        prompts={detail.prompts.map((prompt) => ({
          id: prompt.id,
          label: `${prompt.name} v${prompt.version}`,
        }))}
        midFlight={midFlight}
      />

      <EnrolledList
        rows={enrolled}
        total={total}
        pageIndex={pageIndex}
        pageSize={PAGE_SIZE}
        campaignId={detail.campaign.id}
      />
    </main>
  );
}
