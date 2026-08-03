import { clientEnv } from "@/env";
import { autoSendDecision } from "@/server/ai/personalise";
import { createGmailClient, GmailError, type GmailClient } from "@/server/clients/google";
import { trackingPixelUrl, unsubscribeUrl } from "@/server/crypto/links";
import {
  claimMessageForSend,
  lastSlotReservedAt,
  releaseMessageClaim,
  releaseSendSlot,
  reserveSendSlot,
} from "@/server/db/queries/sending";
import { getWorkspaceSendingContext } from "@/server/db/queries/workspace";
import type { ScopedDb } from "@/server/db/scoped";
import type { TenantRow } from "@/server/db/tenancy";
import { findSuppressed } from "@/server/leads/suppression";
import { composeEmail } from "@/server/mail/compose";
import { FooterError } from "@/server/mail/footer";

import { evaluateSendChecks, type SendCheckInput, type SkipReason } from "./checks";
import { jitterMs } from "./jitter";
import {
  accessTokenFor,
  markDegraded,
  MailboxError,
  resolveSendingMailbox,
  type Mailbox,
} from "./mailbox";
import { warmupState } from "./warmup";
import { localDate } from "./zone";

/**
 * `message.send` — `PLAN.md` §5:
 *
 * "In order: check kill switch → check `doNotContact` → check suppression →
 * check warm-up + daily cap (atomic) → apply jitter delay → send via Gmail API
 * → store `providerMessageId` / `providerThreadId` → increment counter →
 * advance `enrollment.nextRunAt` to the next step → write activity. Any check
 * failing writes status `skipped` with a `skipReason`, never a silent drop."
 *
 * Two deliberate departures from that sequence, both about crash safety:
 *
 * 1. **The jitter is evaluated before the slot is reserved, not after.** §5's
 *    order would have the job hold a consumed slot through a multi-minute
 *    in-process sleep — and a worker restart during that sleep would leave a
 *    message counted against the cap that was never sent. Instead a mailbox
 *    that sent too recently *defers*: the claim is released, no slot is taken,
 *    and the job is rescheduled. What reaches the wire is identical.
 *
 * 2. **The counter is incremented before the send, not after.** Reserving first
 *    is what makes the cap hold under concurrency; incrementing afterwards
 *    would let twenty jobs all read "49 of 50" and all send. A send that
 *    provably failed returns its slot; a send that failed *ambiguously* keeps
 *    it, because counting a message that may have gone out is the conservative
 *    error.
 *
 * Free of Next.js imports so the worker can call it directly.
 */

export type SendOutcome =
  | {
      kind: "sent";
      messageId: string;
      providerMessageId: string;
      providerThreadId: string;
    }
  | { kind: "skipped"; reason: SkipReason; message: string }
  | { kind: "deferred"; runAfter: Date; message: string }
  | { kind: "failed"; message: string; retryable: boolean }
  /** Another attempt already claimed this message. §0 rule 7's guard. */
  | { kind: "already_claimed" };

export interface SendDeps {
  gmail?: GmailClient;
  now?: Date;
  /** Injected in tests so the jitter is deterministic. */
  random?: () => number;
  /** Skips the spacing deferral. Only the "send this one now" path sets it. */
  ignoreSpacing?: boolean;
}

type Message = TenantRow<"messages">;
type Lead = TenantRow<"leads">;

export async function sendMessage(
  data: ScopedDb,
  messageId: string,
  deps: SendDeps = {},
): Promise<SendOutcome> {
  const now = deps.now ?? new Date();

  // §0 rule 7. The status transition *is* the claim: a redelivered job finds
  // the row already out of `scheduled` and stops here rather than sending a
  // second copy of a cold email.
  const claimed = await claimMessageForSend({
    workspaceId: data.workspaceId,
    messageId,
  });
  if (!claimed) return { kind: "already_claimed" };

  try {
    return await attemptSend(data, messageId, now, deps);
  } catch (cause) {
    // Anything unhandled leaves the row claimed and therefore invisible. Put it
    // back so a later attempt — or the operator — can see it.
    await releaseMessageClaim({ workspaceId: data.workspaceId, messageId });
    throw cause;
  }
}

async function attemptSend(
  data: ScopedDb,
  messageId: string,
  now: Date,
  deps: SendDeps,
): Promise<SendOutcome> {
  const message = await data.messages.findById(messageId);
  if (!message) return { kind: "already_claimed" };

  const lead = await data.leads.findById(message.leadId);
  if (!lead) {
    return finishSkipped(data, message, "no_email", "The lead no longer exists.");
  }

  // `enrollment.tick` creates a `scheduled` row with no subject or body and
  // leaves `message.render` to fill them in. If a send job somehow arrives
  // first, `composeEmail` would happily send an empty email under the
  // operator's name — so refuse here instead. Not retryable: the missing
  // content is a bug in the pipeline, and five attempts would not conjure it.
  if (!message.subject?.trim() || !message.bodyText?.trim()) {
    return finishFailed(
      data,
      message,
      "This message was never rendered — it has no subject or body. Re-render it before sending.",
      false,
    );
  }

  const workspace = await getWorkspaceSendingContext(data.workspaceId);
  const campaign = await loadCampaign(data, message);
  const mailbox = await resolveSendingMailbox(data, campaign?.mailboxId ?? null);

  // §3.2: checked here, immediately before the API call — never at enrolment.
  const suppressed = lead.email
    ? (await findSuppressed(data, [lead.email.toLowerCase()])).size > 0
    : false;

  // Phase 4's gate is on *auto*-send. A message carrying `approvedBy` was read
  // and signed off by a person, which is exactly the escape hatch
  // `autoSendDecision` names in its own refusal ("…or send it by hand"), so the
  // gate is not consulted for it. Phase 4's DoD stays true: a message created
  // by `enrollment.tick` has no approver, and is still blocked.
  const generation =
    message.aiGenerationId && !message.approvedBy
      ? await data.aiGenerations.findById(message.aiGenerationId)
      : undefined;

  const checkInput: SendCheckInput = {
    workspace: { sendingPaused: workspace.sendingPaused },
    mailbox: mailbox
      ? {
          status: mailbox.status,
          timezone: mailbox.timezone,
          sendingDays: mailbox.sendingDays,
          windowStart: mailbox.windowStart,
          windowEnd: mailbox.windowEnd,
        }
      : null,
    lead: {
      email: lead.email,
      doNotContact: lead.doNotContact,
      timezone: lead.timezone,
    },
    suppressed,
    autoSend: generation ? autoSendDecision(generation) : null,
    campaignWindow: campaign
      ? {
          sendingDays: campaign.sendingDays,
          windowStart: campaign.windowStart,
          windowEnd: campaign.windowEnd,
        }
      : null,
    now,
  };

  const decision = evaluateSendChecks(checkInput);
  if (!decision.allowed) {
    return finishSkipped(data, message, decision.reason, decision.message);
  }

  // `evaluateSendChecks` returning `allowed` guarantees both of these.
  if (!mailbox || !lead.email) {
    return finishSkipped(data, message, "mailbox_unhealthy", "No mailbox to send from.");
  }

  const date = localDate(now, mailbox.timezone);
  const counterKey = {
    workspaceId: data.workspaceId,
    mailboxId: mailbox.id,
    date,
  };

  // §3.3's jitter, evaluated before the slot is taken — see the module comment.
  if (!deps.ignoreSpacing) {
    const lastSend = await lastSlotReservedAt(counterKey);
    if (lastSend) {
      const runAfter = new Date(lastSend.getTime() + jitterMs(deps.random));
      if (runAfter.getTime() > now.getTime()) {
        await releaseMessageClaim({ workspaceId: data.workspaceId, messageId });
        return {
          kind: "deferred",
          runAfter,
          message: `Spacing sends from ${mailbox.email}; next attempt at ${runAfter.toISOString()}.`,
        };
      }
    }
  }

  // §3.3: warm-up and the daily cap, atomically. The ramp is a function of
  // `warmupStartedAt`, so it cannot be raised by editing one field.
  const ramp = warmupState(
    {
      warmupStartedAt: mailbox.warmupStartedAt,
      dailyCap: campaign?.dailyCap ?? mailbox.dailyCap,
      timezone: mailbox.timezone,
    },
    now,
  );

  const reservation = await reserveSendSlot({ ...counterKey, limit: ramp.limit });
  if (!reservation.granted) {
    // Which ceiling was hit changes what the operator should do: wait a day, or
    // wait for the ramp. They are different sentences and different enum values.
    const warming = ramp.day !== null && !ramp.complete;
    return finishSkipped(
      data,
      message,
      warming ? "warmup_cap" : "daily_cap",
      warming
        ? `Warm-up day ${ramp.day}: ${reservation.sentCount} of ${ramp.limit} sends used. The ramp raises this tomorrow.`
        : `Daily cap reached: ${reservation.sentCount} of ${ramp.limit} sends used for ${mailbox.email}.`,
    );
  }

  try {
    return await deliver(data, { message, lead, mailbox, campaign, now, deps });
  } catch (cause) {
    return await handleSendFailure(data, {
      message,
      counterKey,
      cause,
    });
  }
}

interface DeliverContext {
  message: Message;
  lead: Lead;
  mailbox: Mailbox;
  campaign: TenantRow<"campaigns"> | null;
  now: Date;
  deps: SendDeps;
}

async function deliver(data: ScopedDb, context: DeliverContext): Promise<SendOutcome> {
  const { message, lead, mailbox, campaign, now, deps } = context;

  const workspace = await getWorkspaceSendingContext(data.workspaceId);
  const claims = {
    workspaceId: data.workspaceId,
    leadId: lead.id,
    messageId: message.id,
  };

  const appUrl = clientEnv.NEXT_PUBLIC_APP_URL;

  const composed = composeEmail({
    from: { email: mailbox.email, name: await senderName(data, mailbox) },
    to: { email: lead.email ?? "", name: leadName(lead) },
    subject: message.subject ?? "",
    body: message.bodyText ?? "",
    // §3.2: required in every outbound email. `composeEmail` throws without it.
    postalAddress: workspace.postalAddress ?? "",
    unsubscribeUrl: unsubscribeUrl(appUrl, claims),
    // §3.2: opt-in per campaign, defaults off.
    trackingPixelUrl: campaign?.trackOpens ? trackingPixelUrl(appUrl, claims) : null,
    ...(message.providerThreadId ? { references: message.providerThreadId } : {}),
  });

  const { accessToken } = await accessTokenFor(data, mailbox, { now });
  const gmail = deps.gmail ?? createGmailClient();

  const sent = await gmail.send({
    accessToken,
    raw: composed.raw,
    ...(message.providerThreadId ? { threadId: message.providerThreadId } : {}),
  });

  await data.messages.update(
    message.id,
    {
      status: "sent",
      sentAt: now,
      subject: composed.subject,
      bodyText: composed.text,
      bodyHtml: composed.html,
      providerMessageId: sent.messageId,
      providerThreadId: sent.threadId,
      error: null,
      skipReason: null,
    },
    "message.sent",
  );

  // §4: "this is the 'last interaction' timeline; every state change in the
  // system writes here."
  await data.activities.insert(
    {
      leadId: lead.id,
      actor: "system",
      type: "email_sent",
      summary: `Email sent from ${mailbox.email} — ${composed.subject}`,
      metadata: {
        messageId: message.id,
        mailboxId: mailbox.id,
        providerMessageId: sent.messageId,
        providerThreadId: sent.threadId,
      },
    },
    "message.sent",
  );

  // A lead who has been written to is no longer `new`. Later stages are earned
  // by the prospect's own actions, so only the pre-contact stages advance.
  if (lead.stage === "new" || lead.stage === "researching" || lead.stage === "ready") {
    await data.leads.update(lead.id, { stage: "contacted" }, "message.sent");
  }

  return {
    kind: "sent",
    messageId: message.id,
    providerMessageId: sent.messageId,
    providerThreadId: sent.threadId,
  };
}

async function handleSendFailure(
  data: ScopedDb,
  input: {
    message: Message;
    counterKey: { workspaceId: string; mailboxId: string; date: string };
    cause: unknown;
  },
): Promise<SendOutcome> {
  const { cause } = input;

  // A missing postal address is a configuration problem, not a send failure.
  // §3.2 makes the footer mandatory, so this is a refusal, and it is reported
  // as one the operator can fix in one click.
  if (cause instanceof FooterError) {
    await releaseSendSlot(input.counterKey);
    return finishFailed(data, input.message, cause.message, true);
  }

  if (cause instanceof MailboxError) {
    await releaseSendSlot(input.counterKey);
    return finishFailed(data, input.message, cause.message, cause.kind === "transient");
  }

  if (cause instanceof GmailError) {
    // The whole reason `GmailError` distinguishes `unknown`: only a *definite*
    // rejection may return its slot. An ambiguous failure keeps it, because the
    // message may already be in the prospect's inbox.
    if (cause.kind !== "unknown") {
      await releaseSendSlot(input.counterKey);
    }

    if (cause.kind === "forbidden") {
      await markDegraded(data, input.counterKey.mailboxId, cause.message);
    }

    return finishFailed(data, input.message, cause.message, cause.safeToRetry);
  }

  // Unknown failures are treated like an ambiguous Gmail failure: the slot is
  // kept, because nothing here proves the message did not go out.
  const message = cause instanceof Error ? cause.message : String(cause);
  return finishFailed(data, input.message, message, false);
}

/* -------------------------------------------------------------------------
 * Terminal states
 * ---------------------------------------------------------------------- */

async function finishSkipped(
  data: ScopedDb,
  message: Message,
  reason: SkipReason,
  explanation: string,
): Promise<SendOutcome> {
  // §5: "never a silent drop". The reason is stored on the row *and* written to
  // the timeline, because the operator looks at the lead, not at the message.
  await data.messages.update(
    message.id,
    { status: "skipped", skipReason: reason, error: explanation },
    "message.skipped",
  );

  await data.activities.insert(
    {
      leadId: message.leadId,
      actor: "system",
      type: "email_skipped",
      summary: explanation,
      metadata: { messageId: message.id, skipReason: reason },
    },
    "message.skipped",
  );

  return { kind: "skipped", reason, message: explanation };
}

async function finishFailed(
  data: ScopedDb,
  message: Message,
  explanation: string,
  retryable: boolean,
): Promise<SendOutcome> {
  await data.messages.update(
    message.id,
    { status: "failed", error: explanation },
    "message.failed",
  );

  await data.activities.insert(
    {
      leadId: message.leadId,
      actor: "system",
      type: "email_failed",
      summary: explanation,
      metadata: { messageId: message.id, retryable },
    },
    "message.failed",
  );

  return { kind: "failed", message: explanation, retryable };
}

/* -------------------------------------------------------------------------
 * Loading
 * ---------------------------------------------------------------------- */

async function loadCampaign(
  data: ScopedDb,
  message: Message,
): Promise<TenantRow<"campaigns"> | null> {
  if (!message.enrollmentId) return null;

  const enrollment = await data.enrollments.findById(message.enrollmentId);
  if (!enrollment) return null;

  return (await data.campaigns.findById(enrollment.campaignId)) ?? null;
}

/** The operator's own name, for the `From` display name. */
async function senderName(data: ScopedDb, mailbox: Mailbox): Promise<string | null> {
  const user = await data.users.findById(mailbox.userId);
  return user?.name ?? null;
}

function leadName(lead: Lead): string | null {
  const name = [lead.firstName, lead.lastName].filter(Boolean).join(" ").trim();
  return name.length > 0 ? name : null;
}
