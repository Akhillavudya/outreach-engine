import { generateForLead } from "@/server/ai/personalise";
import type { LlmProvider } from "@/server/clients/llm";
import { getWorkspaceSendingContext } from "@/server/db/queries/workspace";
import type { ScopedDb } from "@/server/db/scoped";
import { buildBookingLink } from "@/server/meetings/booking-link";
import type { TenantRow } from "@/server/db/tenancy";
import { isUniqueViolation } from "@/server/leads/repository";
import { resolveSendingMailbox } from "@/server/sending/mailbox";

import { MergeFieldError, mergeValuesFor, renderMergeTemplate } from "./merge";

/**
 * `message.render` — `PLAN.md` §5:
 *
 * "If the step uses AI, call the personalisation service. Render templates. If
 * `campaign.requireApproval`, set status `draft` and create a task. Otherwise
 * emit `message.send`."
 *
 * Free of Next.js imports, like `personalise.ts` and `send.ts`, so the worker
 * and the integration test can call it directly.
 *
 * **This is where §3.1 is structurally enforced.** A `linkedin_manual` or
 * `whatsapp_manual` step leaves this function as a `draft` with a task and
 * *without* an `onReadyToSend` call. There is no branch that could enqueue one,
 * so no future change to the sending engine can start automating LinkedIn by
 * accident — the only path to a send is one this function declines to take.
 *
 * It is also where §6's confidence gate is applied. Phase 5 applies it again at
 * send time, but a low-confidence message discovered *there* is a dead row the
 * operator has to find; discovered here, it is a draft with an editor in front
 * of it. Same rule, applied where the operator can still act on it.
 */

export type RenderOutcome =
  | { kind: "ready"; messageId: string }
  | {
      kind: "draft";
      messageId: string;
      reason: "approval_required" | "manual_channel" | "needs_context" | "low_confidence";
    }
  | { kind: "failed"; messageId: string; message: string }
  /** Not `scheduled`, already rendered, or the row is gone. §0 rule 7's guard. */
  | { kind: "already_rendered"; messageId: string };

export interface RenderDeps {
  now?: Date;
  /** Injected in tests. Defaults to the provider named by `LLM_PROVIDER`. */
  provider?: LlmProvider;
  /**
   * Called for a message that may be sent without a person reading it. The
   * worker enqueues `message.send`; the integration test sends inline.
   */
  onReadyToSend?: (input: { workspaceId: string; messageId: string }) => Promise<void>;
}

type Message = TenantRow<"messages">;

/** Task types this job creates. All idempotent through `(messageId, type)`. */
const TASK = {
  review: "review_draft",
  context: "add_context",
  linkedin: "send_linkedin",
  whatsapp: "send_whatsapp",
} as const;

export async function renderMessage(
  data: ScopedDb,
  messageId: string,
  deps: RenderDeps = {},
): Promise<RenderOutcome> {
  const now = deps.now ?? new Date();

  const message = await data.messages.findById(messageId);
  if (!message) return { kind: "already_rendered", messageId };

  // Idempotent by observation rather than by a claim: an LLM call has no
  // natural unique key, so the check is "does this row already have words in
  // it". A redelivered job therefore costs one read, not one generation.
  if (message.status !== "scheduled") return { kind: "already_rendered", messageId };
  if (message.bodyText?.trim()) return { kind: "already_rendered", messageId };

  if (!message.enrollmentId || !message.stepId) {
    return finishFailed(
      data,
      message,
      "This message is not attached to a sequence step, so there is nothing to render from.",
    );
  }

  const enrollment = await data.enrollments.findById(message.enrollmentId);
  const step = await data.sequenceSteps.findById(message.stepId);
  const lead = await data.leads.findById(message.leadId);

  if (!enrollment || !step || !lead) {
    return finishFailed(data, message, "The step or lead behind this message is gone.");
  }

  const campaign = await data.campaigns.findById(enrollment.campaignId);
  if (!campaign) {
    return finishFailed(data, message, "The campaign behind this message is gone.");
  }

  const leadName = [lead.firstName, lead.lastName].filter(Boolean).join(" ").trim();
  const who = leadName.length > 0 ? leadName : (lead.email ?? "this lead");
  const stepLabel = `step ${step.stepIndex + 1}`;

  /* ---------------------------------------------------------------------
   * 1. Produce the words
   * ------------------------------------------------------------------ */

  let subject: string;
  let bodyText: string;
  let aiGenerationId: string | null = null;
  /** Set when §6's gate says a person must read this before it goes out. */
  let forceApproval = false;

  if (step.useAi) {
    const generated = await generateForLead(data, lead.id, {
      ...(step.aiPromptId ? { promptId: step.aiPromptId } : {}),
      ...(deps.provider ? { provider: deps.provider } : {}),
    });

    if (generated.kind === "blocked") {
      // §6: fewer than two concrete facts about this specific business. The
      // model is not called at all, and no email is written — the operator is
      // asked for the one thing that would make a message worth sending.
      await data.messages.update(
        message.id,
        { status: "draft", scheduledAt: null },
        "message.needs_context",
      );

      await createTask(data, {
        leadId: lead.id,
        messageId: message.id,
        type: TASK.context,
        title: `Add context for ${who} — ${stepLabel} of ${campaign.name} has nothing to personalise on`,
        dueAt: now,
      });

      return { kind: "draft", messageId, reason: "needs_context" };
    }

    subject = generated.output.subject;
    bodyText = generated.output.body;
    aiGenerationId = generated.generationId;
    // Not `campaign.requireApproval || …`: the gate overrides the campaign's
    // setting in one direction only. A campaign that asked for approval always
    // gets it; a campaign that did not still gets it when confidence is low.
    forceApproval = generated.confidence !== "high";
  } else {
    try {
      const values = mergeValuesFor({
        lead: {
          firstName: lead.firstName,
          lastName: lead.lastName,
          title: lead.title,
          city: lead.city,
          country: lead.country,
        },
        company: await loadCompany(data, lead.companyId),
        sender: await loadSender(data, campaign.mailboxId),
        // §8 Phase 8. Built per message rather than per campaign because the
        // token inside it names this lead — see `meetings/booking-link.ts`.
        bookingLink: buildBookingLink({
          bookingUrl: (await getWorkspaceSendingContext(data.workspaceId)).bookingUrl,
          workspaceId: data.workspaceId,
          lead: {
            id: lead.id,
            firstName: lead.firstName,
            lastName: lead.lastName,
            email: lead.email,
          },
        }),
      });

      subject = renderMergeTemplate(step.subjectTemplate ?? "", values);
      bodyText = renderMergeTemplate(step.bodyTemplate ?? "", values);
    } catch (cause) {
      if (!(cause instanceof MergeFieldError)) throw cause;
      // A broken template breaks every remaining lead too, so failing loudly is
      // right: the tick's `failed` branch pauses the enrollment and raises a
      // task, which is how the operator finds out before the next 200 leads do.
      return finishFailed(data, message, cause.message);
    }
  }

  if (step.channel === "email" && !subject.trim()) {
    return finishFailed(data, message, "This step produced no subject line.");
  }
  if (!bodyText.trim()) {
    return finishFailed(data, message, "This step produced an empty message.");
  }

  /* ---------------------------------------------------------------------
   * 2. Route it
   * ------------------------------------------------------------------ */

  // §3.1: the manual channels never reach the sending engine. The operator
  // copies the text and presses send themselves, then logs it on `/tasks`.
  if (step.channel === "linkedin_manual" || step.channel === "whatsapp_manual") {
    await data.messages.update(
      message.id,
      {
        status: "draft",
        subject: subject.trim() || null,
        bodyText,
        ...(aiGenerationId ? { aiGenerationId } : {}),
        scheduledAt: null,
      },
      "message.drafted",
    );

    await createTask(data, {
      leadId: lead.id,
      messageId: message.id,
      type: step.channel === "linkedin_manual" ? TASK.linkedin : TASK.whatsapp,
      title: `${step.channel === "linkedin_manual" ? "Send on LinkedIn" : "Send on WhatsApp"} to ${who} — ${stepLabel} of ${campaign.name}`,
      dueAt: now,
    });

    // No `onReadyToSend` on this branch. That absence is the enforcement.
    return { kind: "draft", messageId, reason: "manual_channel" };
  }

  if (campaign.requireApproval || forceApproval) {
    await data.messages.update(
      message.id,
      {
        status: "draft",
        subject,
        bodyText,
        ...(aiGenerationId ? { aiGenerationId } : {}),
        scheduledAt: null,
      },
      "message.drafted",
    );

    await createTask(data, {
      leadId: lead.id,
      messageId: message.id,
      type: TASK.review,
      title: forceApproval
        ? `Review ${stepLabel} for ${who} — held back, nothing specific enough to send on`
        : `Review ${stepLabel} for ${who} in ${campaign.name}`,
      dueAt: now,
    });

    return {
      kind: "draft",
      messageId,
      reason: forceApproval ? "low_confidence" : "approval_required",
    };
  }

  await data.messages.update(
    message.id,
    {
      status: "scheduled",
      subject,
      bodyText,
      ...(aiGenerationId ? { aiGenerationId } : {}),
      scheduledAt: now,
    },
    "message.rendered",
  );

  await deps.onReadyToSend?.({ workspaceId: data.workspaceId, messageId });
  return { kind: "ready", messageId };
}

/* -------------------------------------------------------------------------
 * Helpers
 * ---------------------------------------------------------------------- */

async function loadCompany(
  data: ScopedDb,
  companyId: string | null,
): Promise<{ name: string | null; domain: string | null } | null> {
  if (!companyId) return null;
  const company = await data.companies.findById(companyId);
  return company ? { name: company.name, domain: company.domain } : null;
}

/** The `{{senderName}}` / `{{senderEmail}}` pair, from the campaign's mailbox. */
async function loadSender(
  data: ScopedDb,
  campaignMailboxId: string | null,
): Promise<{ name: string | null; email: string | null } | null> {
  const mailbox = await resolveSendingMailbox(data, campaignMailboxId);
  if (!mailbox) return null;

  const user = await data.users.findById(mailbox.userId);
  return { name: user?.name ?? null, email: mailbox.email };
}

/**
 * Creates a task unless one of that type already exists for the message.
 *
 * §0 rule 7, through the `(messageId, type)` unique index added in migration
 * 0005 — not a check-then-write. A re-rendered message must not leave the
 * operator two identical rows to clear.
 */
async function createTask(
  data: ScopedDb,
  input: {
    leadId: string;
    messageId: string;
    type: string;
    title: string;
    dueAt: Date;
  },
): Promise<void> {
  try {
    await data.tasks.insert(
      {
        leadId: input.leadId,
        messageId: input.messageId,
        type: input.type,
        title: input.title,
        dueAt: input.dueAt,
      },
      `task.${input.type}`,
    );
  } catch (cause) {
    if (!isUniqueViolation(cause)) throw cause;
  }
}

async function finishFailed(
  data: ScopedDb,
  message: Message,
  explanation: string,
): Promise<RenderOutcome> {
  await data.messages.update(
    message.id,
    { status: "failed", error: explanation },
    "message.render_failed",
  );

  await data.activities.insert(
    {
      leadId: message.leadId,
      actor: "system",
      type: "message_render_failed",
      summary: explanation,
      metadata: { messageId: message.id },
    },
    "message.render_failed",
  );

  return { kind: "failed", messageId: message.id, message: explanation };
}
