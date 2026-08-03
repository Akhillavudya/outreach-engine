import { asc, eq } from "drizzle-orm";

import type { CampaignStatus } from "@/server/db/enums";
import type { ScopedDb } from "@/server/db/scoped";
import type { TenantRow } from "@/server/db/tenancy";

import { validateTemplate } from "./merge";
import { DEFAULT_STEP_DELAY_DAYS } from "./schedule";
import { listSteps, type StepResult } from "./steps";

/**
 * Creating and configuring a campaign — `PLAN.md` §8 Phase 6's "campaign
 * builder", minus the screens.
 *
 * The interesting decisions here are both about *refusing* things:
 *
 *  - a new campaign arrives with four steps already in it, because an empty
 *    sequence editor asks the operator to invent a cadence, and 0/3/7/14 is the
 *    one this phase is specified around;
 *  - those steps are skeletons carrying {@link UNFINISHED_MARKER}, and a
 *    campaign cannot be activated while any of them still does. A half-written
 *    template that reaches a stranger under the operator's name is not
 *    recoverable by editing it afterwards.
 */

export type Campaign = TenantRow<"campaigns">;

/**
 * The token that says "this step is not written yet".
 *
 * Deliberately ugly and greppable. The alternative — seeding plausible-looking
 * copy — would produce a campaign that *works* when activated untouched, and
 * sends a mail merge to two hundred people (§0 rule 5, §6 on generic
 * personalisation being worse than none).
 */
export const UNFINISHED_MARKER = "TODO:";

/**
 * §8 Phase 6's stated defaults: "Follow-ups at configurable intervals — default
 * 3, 7, and 14 days", which with the first touch makes four steps.
 *
 * The delays are *relative* (D27), so these land on days 0, 3, 10 and 24 — which
 * the sequence editor states above the list, because nobody reads "3, 7, 14"
 * and thinks "day 24".
 */
const DEFAULT_STEPS = [
  {
    subjectTemplate: `TODO: subject for {{company|your team}}`,
    bodyTemplate: `Hi {{firstName}},\n\nTODO: one specific, checkable thing about their business — this is the whole email.\n\nTODO: one clear ask.\n\n{{senderName}}`,
  },
  {
    subjectTemplate: `TODO: subject`,
    bodyTemplate: `Hi {{firstName}},\n\nTODO: a second angle, not a nudge. "Just checking in" is why follow-ups get ignored.\n\n{{senderName}}`,
  },
  {
    subjectTemplate: `TODO: subject`,
    bodyTemplate: `Hi {{firstName}},\n\nTODO: something useful they can act on whether or not they reply.\n\n{{senderName}}`,
  },
  {
    subjectTemplate: `TODO: subject`,
    bodyTemplate: `Hi {{firstName}},\n\nTODO: the close — say plainly that this is the last email, and mean it.\n\n{{senderName}}`,
  },
] as const;

/**
 * Creates a campaign with the default four-step sequence.
 *
 * `draft`, always. A campaign that started `active` would begin sending the
 * moment someone was enrolled, before anyone had read the steps.
 */
export async function createCampaignWithDefaultSequence(
  data: ScopedDb,
  input: { name: string; mailboxId: string | null },
): Promise<Campaign> {
  return data.transaction(async (tx) => {
    const campaign = await tx.campaigns.insert(
      {
        name: input.name,
        status: "draft",
        mailboxId: input.mailboxId,
      },
      "campaign.create",
    );

    await tx.sequenceSteps.insertMany(
      DEFAULT_STEPS.map((step, index) => ({
        campaignId: campaign.id,
        stepIndex: index,
        channel: "email" as const,
        delayDays: DEFAULT_STEP_DELAY_DAYS[index] ?? 7,
        delayHours: 0,
        subjectTemplate: step.subjectTemplate,
        bodyTemplate: step.bodyTemplate,
        useAi: false,
      })),
      "sequence_step.create",
    );

    return campaign;
  });
}

export interface CampaignSettingsInput {
  name: string;
  mailboxId: string | null;
  /** Null inherits the mailbox's cap — §4. */
  dailyCap: number | null;
  sendingDays: number[] | null;
  windowStart: number | null;
  windowEnd: number | null;
  stopOnReply: boolean;
  requireApproval: boolean;
  trackOpens: boolean;
}

export async function updateCampaignSettings(
  data: ScopedDb,
  campaignId: string,
  input: CampaignSettingsInput,
): Promise<StepResult<Campaign>> {
  if (input.name.trim().length === 0) {
    return { ok: false, message: "A campaign needs a name." };
  }

  if (
    input.windowStart !== null &&
    input.windowEnd !== null &&
    input.windowStart >= input.windowEnd
  ) {
    return { ok: false, message: "The window has to close after it opens." };
  }

  const updated = await data.campaigns.update(
    campaignId,
    {
      name: input.name.trim(),
      mailboxId: input.mailboxId,
      dailyCap: input.dailyCap,
      sendingDays: input.sendingDays,
      windowStart: input.windowStart,
      windowEnd: input.windowEnd,
      stopOnReply: input.stopOnReply,
      requireApproval: input.requireApproval,
      trackOpens: input.trackOpens,
    },
    "campaign.update",
  );

  if (!updated) return { ok: false, message: "That campaign no longer exists." };
  return { ok: true, data: updated };
}

/**
 * Moves a campaign between `draft`, `active`, `paused` and `archived`.
 *
 * Activation is the only transition with conditions, and each one exists
 * because the alternative is a campaign that looks live and either sends
 * nothing or sends something embarrassing:
 *
 *  - no steps → nothing would ever go out;
 *  - no mailbox → every send skips `mailbox_unhealthy`;
 *  - an unfinished template → a stranger receives the word "TODO";
 *  - a broken merge field → every message for every lead fails to render.
 */
export async function setCampaignStatus(
  data: ScopedDb,
  campaignId: string,
  status: CampaignStatus,
): Promise<StepResult<Campaign>> {
  const campaign = await data.campaigns.findById(campaignId);
  if (!campaign) return { ok: false, message: "That campaign no longer exists." };

  if (status === "active") {
    const blocked = await activationBlocker(data, campaign);
    if (blocked) return { ok: false, message: blocked };
  }

  const updated = await data.campaigns.update(
    campaignId,
    { status },
    `campaign.${status}`,
  );
  if (!updated) return { ok: false, message: "That campaign no longer exists." };

  return { ok: true, data: updated };
}

/** The reason this campaign cannot be activated, or `null` if it can. */
export async function activationBlocker(
  data: ScopedDb,
  campaign: Campaign,
): Promise<string | null> {
  if (!campaign.mailboxId) {
    const mailboxes = await data.mailboxes.findMany({ limit: 2 });
    if (mailboxes.length !== 1) {
      return "Choose the mailbox this campaign sends from before activating it.";
    }
  }

  const steps = await listSteps(data, campaign.id);
  if (steps.length === 0) {
    return "This campaign has no steps, so activating it would send nothing.";
  }

  for (const step of steps) {
    const label = `Step ${step.stepIndex + 1}`;

    if (step.useAi) continue;

    const body = step.bodyTemplate ?? "";
    if (body.trim().length === 0) {
      return `${label} has no body. Write it, or turn on AI personalisation.`;
    }

    if (
      body.includes(UNFINISHED_MARKER) ||
      (step.subjectTemplate ?? "").includes(UNFINISHED_MARKER)
    ) {
      return `${label} is still the skeleton it was created with. Rewrite it before anyone receives it.`;
    }

    if (step.channel === "email" && !(step.subjectTemplate ?? "").trim()) {
      return `${label} has no subject line.`;
    }

    for (const [what, template] of [
      ["subject", step.subjectTemplate],
      ["body", step.bodyTemplate],
    ] as const) {
      if (!template) continue;
      const check = validateTemplate(template);
      if (!check.ok) return `${label}'s ${what}: ${check.message}`;
    }
  }

  return null;
}

/** Everything the campaign detail page needs, in one call. */
export async function loadCampaignDetail(data: ScopedDb, campaignId: string) {
  const campaign = await data.campaigns.findById(campaignId);
  if (!campaign) return null;

  const [steps, mailboxes, prompts] = await Promise.all([
    listSteps(data, campaignId),
    data.mailboxes.findMany({ orderBy: (t) => asc(t.createdAt) }),
    data.aiPrompts.findMany({
      where: (t) => eq(t.active, true),
      orderBy: (t) => asc(t.name),
    }),
  ]);

  return { campaign, steps, mailboxes, prompts };
}
