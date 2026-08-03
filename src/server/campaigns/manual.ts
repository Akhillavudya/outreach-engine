import { and, eq, isNull } from "drizzle-orm";

import type { ScopedDb } from "@/server/db/scoped";

/**
 * The operator's two hands-on transitions — `PLAN.md` §3.1 and §8 Phase 6:
 *
 * "The system generates the message, shows a copy button and a deep link to the
 * conversation, and the operator logs the send with one click."
 *
 * {@link markManualSent} is that click. What makes it worth its own module is
 * what it deliberately does *not* need: no special case anywhere in
 * `enrollment.tick`. Writing `sentAt` is exactly what `deliver()` writes after
 * a Gmail call, and the tick anchors the next step on `sentAt` without caring
 * which of the two put it there. A LinkedIn step at index 1 therefore schedules
 * step 2 by the identical rule as an email step — which is the property that
 * keeps §3.1's manual channels first-class rather than bolted on.
 */

export interface ManualResult {
  ok: boolean;
  message: string;
}

export interface ManualOptions {
  now?: Date;
}

/**
 * Records that the operator sent a manual-channel message themselves.
 *
 * Refuses anything on the `email` channel: an email the system could have sent
 * must go through `message.send`, which is where suppression, the daily cap and
 * the warm-up ramp are enforced. Letting this mark an email as sent would be a
 * way around every one of them.
 */
export async function markManualSent(
  data: ScopedDb,
  messageId: string,
  options: ManualOptions = {},
): Promise<ManualResult> {
  const now = options.now ?? new Date();

  const message = await data.messages.findById(messageId);
  if (!message) return { ok: false, message: "That message no longer exists." };

  if (message.channel === "email") {
    return {
      ok: false,
      message:
        "This is an email step. Approve it in Drafts so it goes out through the sending engine, where suppression and the daily cap apply.",
    };
  }

  if (message.status === "sent") {
    return { ok: true, message: "Already logged as sent." };
  }

  if (message.status !== "draft" && message.status !== "scheduled") {
    return { ok: false, message: "That step is no longer waiting to be sent." };
  }

  const channelName = message.channel === "linkedin_manual" ? "LinkedIn" : "WhatsApp";

  await data.messages.update(
    messageId,
    { status: "sent", sentAt: now, error: null, skipReason: null },
    "message.manually_sent",
  );

  await completeTasksFor(data, messageId, now);

  await data.activities.insert(
    {
      leadId: message.leadId,
      actor: "user",
      type: "manual_message_sent",
      summary: `Sent on ${channelName} by hand.`,
      metadata: { messageId, channel: message.channel },
    },
    "message.manually_sent",
  );

  // The same stage advance `deliver()` performs. Later stages are earned by the
  // prospect's own actions, so only the pre-contact ones move.
  const lead = await data.leads.findById(message.leadId);
  if (
    lead &&
    (lead.stage === "new" || lead.stage === "researching" || lead.stage === "ready")
  ) {
    await data.leads.update(lead.id, { stage: "contacted" }, "message.manually_sent");
  }

  return { ok: true, message: `Logged as sent on ${channelName}.` };
}

/**
 * The operator read this step and chose to pass on it.
 *
 * The step still counts as having happened: `retryPlanFor("operator_skipped")`
 * returns `proceed`, and the tick anchors the next delay on this row's
 * `updatedAt`. Skipping one touch should shift the sequence, not end it.
 */
export async function skipStep(
  data: ScopedDb,
  messageId: string,
  options: ManualOptions = {},
): Promise<ManualResult> {
  const now = options.now ?? new Date();

  const message = await data.messages.findById(messageId);
  if (!message) return { ok: false, message: "That message no longer exists." };

  if (message.status !== "draft" && message.status !== "scheduled") {
    return { ok: false, message: "That step has already been sent or cancelled." };
  }

  await data.messages.update(
    messageId,
    {
      status: "skipped",
      skipReason: "operator_skipped",
      error: "Skipped by the operator.",
    },
    "message.operator_skipped",
  );

  await completeTasksFor(data, messageId, now);

  await data.activities.insert(
    {
      leadId: message.leadId,
      actor: "user",
      type: "sequence_step_skipped",
      summary: "Step skipped by the operator — the sequence continues from here.",
      metadata: { messageId },
    },
    "message.operator_skipped",
  );

  return { ok: true, message: "Step skipped. The next one is scheduled from now." };
}

/** Clears every open task attached to a message. */
async function completeTasksFor(
  data: ScopedDb,
  messageId: string,
  now: Date,
): Promise<void> {
  const open = await data.tasks.findMany({
    where: (t) => and(eq(t.messageId, messageId), isNull(t.completedAt)),
  });

  for (const task of open) {
    await data.tasks.update(task.id, { completedAt: now }, "task.completed");
  }
}
