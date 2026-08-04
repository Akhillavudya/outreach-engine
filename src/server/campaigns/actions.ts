"use server";

import { revalidatePath } from "next/cache";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";

import { requireSession } from "@/server/auth";
import { scopedDb } from "@/server/db/scoped";
import { enqueueMessageSend } from "@/server/jobs/queue";

import {
  createCampaignWithDefaultSequence,
  setCampaignStatus,
  updateCampaignSettings,
} from "./campaign";
import { actOnEnrollment, enrolLead } from "./enrol";
import { markManualSent, skipStep } from "./manual";
import { MAX_SEQUENCE_STEPS } from "./schedule";
import { addStep, deleteStep, reorderSteps, updateStep } from "./steps";

/**
 * The UI's entry points into Phase 6.
 *
 * Thin, like `src/server/ai/actions.ts` and `src/server/sending/actions.ts`:
 * authenticate, validate, delegate, return a sentence. Nothing here decides
 * scheduling policy — that lives in `./tick.ts` and `./schedule.ts`, where the
 * worker reaches it without going through React.
 *
 * Every action re-derives the workspace from the session and never accepts it
 * as an argument. A Server Action's arguments arrive over the network from the
 * browser and are exactly as attacker-controlled as a request body.
 */

export type ActionResult<T> = { ok: true; data: T } | { ok: false; error: string };

const CAMPAIGNS_PATH = "/campaigns";

async function scoped() {
  const session = await requireSession();
  return scopedDb(session.workspaceId, { userId: session.userId });
}

/* -------------------------------------------------------------------------
 * Campaigns
 * ---------------------------------------------------------------------- */

const createSchema = z.object({
  name: z.string().trim().min(1, "Give the campaign a name.").max(120),
  mailboxId: z.uuid().nullable(),
});

export async function createCampaignAction(
  input: z.infer<typeof createSchema>,
): Promise<ActionResult<{ campaignId: string }>> {
  const parsed = createSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid request." };
  }

  const data = await scoped();
  const campaign = await createCampaignWithDefaultSequence(data, parsed.data);

  revalidatePath(CAMPAIGNS_PATH);
  return { ok: true, data: { campaignId: campaign.id } };
}

const settingsSchema = z.object({
  campaignId: z.uuid(),
  name: z.string().trim().min(1).max(120),
  mailboxId: z.uuid().nullable(),
  dailyCap: z.number().int().min(0).max(500).nullable(),
  sendingDays: z.array(z.number().int().min(1).max(7)).nullable(),
  windowStart: z.number().int().min(0).max(1440).nullable(),
  windowEnd: z.number().int().min(0).max(1440).nullable(),
  stopOnReply: z.boolean(),
  requireApproval: z.boolean(),
  trackOpens: z.boolean(),
});

export async function updateCampaignAction(
  input: z.infer<typeof settingsSchema>,
): Promise<ActionResult<{ message: string }>> {
  const parsed = settingsSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid request." };
  }

  const { campaignId, ...settings } = parsed.data;
  const data = await scoped();
  const result = await updateCampaignSettings(data, campaignId, settings);
  if (!result.ok) return { ok: false, error: result.message };

  revalidatePath(`${CAMPAIGNS_PATH}/${campaignId}`);
  revalidatePath(CAMPAIGNS_PATH);
  return { ok: true, data: { message: "Saved." } };
}

const statusSchema = z.object({
  campaignId: z.uuid(),
  status: z.enum(["draft", "active", "paused", "archived"]),
});

export async function setCampaignStatusAction(
  input: z.infer<typeof statusSchema>,
): Promise<ActionResult<{ message: string }>> {
  const parsed = statusSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };

  const data = await scoped();
  const result = await setCampaignStatus(
    data,
    parsed.data.campaignId,
    parsed.data.status,
  );
  if (!result.ok) return { ok: false, error: result.message };

  revalidatePath(`${CAMPAIGNS_PATH}/${parsed.data.campaignId}`);
  revalidatePath(CAMPAIGNS_PATH);

  return {
    ok: true,
    data: {
      message:
        parsed.data.status === "active"
          ? "Active. The next tick picks up anyone enrolled."
          : `Campaign ${parsed.data.status}.`,
    },
  };
}

/* -------------------------------------------------------------------------
 * Sequence steps
 * ---------------------------------------------------------------------- */

const stepSchema = z.object({
  channel: z.enum(["email", "linkedin_manual", "whatsapp_manual"]),
  delayDays: z.number().int().min(0).max(365),
  delayHours: z.number().int().min(0).max(23),
  subjectTemplate: z.string().max(500).nullable(),
  bodyTemplate: z.string().max(20_000).nullable(),
  useAi: z.boolean(),
  aiPromptId: z.uuid().nullable(),
});

export async function addStepAction(
  input: { campaignId: string } & z.infer<typeof stepSchema>,
): Promise<ActionResult<{ stepId: string }>> {
  const parsed = stepSchema.extend({ campaignId: z.uuid() }).safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid request." };
  }

  const { campaignId, ...step } = parsed.data;
  const data = await scoped();
  const result = await addStep(data, campaignId, step);
  if (!result.ok) return { ok: false, error: result.message };

  revalidatePath(`${CAMPAIGNS_PATH}/${campaignId}`);
  return { ok: true, data: { stepId: result.data.id } };
}

export async function updateStepAction(
  input: { campaignId: string; stepId: string } & z.infer<typeof stepSchema>,
): Promise<ActionResult<{ message: string }>> {
  const parsed = stepSchema
    .extend({ campaignId: z.uuid(), stepId: z.uuid() })
    .safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid request." };
  }

  const { campaignId, stepId, ...step } = parsed.data;
  const data = await scoped();
  const result = await updateStep(data, stepId, step);
  if (!result.ok) return { ok: false, error: result.message };

  revalidatePath(`${CAMPAIGNS_PATH}/${campaignId}`);
  return { ok: true, data: { message: "Step saved." } };
}

const deleteStepSchema = z.object({ campaignId: z.uuid(), stepId: z.uuid() });

export async function deleteStepAction(
  input: z.infer<typeof deleteStepSchema>,
): Promise<ActionResult<{ message: string }>> {
  const parsed = deleteStepSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };

  const data = await scoped();
  const result = await deleteStep(data, parsed.data.stepId);
  if (!result.ok) return { ok: false, error: result.message };

  revalidatePath(`${CAMPAIGNS_PATH}/${parsed.data.campaignId}`);
  return { ok: true, data: { message: "Step removed." } };
}

const reorderSchema = z.object({
  campaignId: z.uuid(),
  orderedIds: z.array(z.uuid()).min(1).max(MAX_SEQUENCE_STEPS),
});

export async function reorderStepsAction(
  input: z.infer<typeof reorderSchema>,
): Promise<ActionResult<{ message: string }>> {
  const parsed = reorderSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };

  const data = await scoped();
  const result = await reorderSteps(data, parsed.data.campaignId, parsed.data.orderedIds);
  if (!result.ok) return { ok: false, error: result.message };

  revalidatePath(`${CAMPAIGNS_PATH}/${parsed.data.campaignId}`);
  return { ok: true, data: { message: "Order saved." } };
}

/* -------------------------------------------------------------------------
 * Enrolment
 * ---------------------------------------------------------------------- */

const enrolSchema = z.object({ leadId: z.uuid(), campaignId: z.uuid() });

export async function enrolLeadAction(
  input: z.infer<typeof enrolSchema>,
): Promise<ActionResult<{ message: string }>> {
  const parsed = enrolSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };

  const data = await scoped();
  const outcome = await enrolLead(data, parsed.data);
  if (outcome.kind === "refused") return { ok: false, error: outcome.message };

  revalidatePath("/leads");
  revalidatePath(`${CAMPAIGNS_PATH}/${parsed.data.campaignId}`);
  return { ok: true, data: { message: outcome.message } };
}

const enrollmentActionSchema = z.object({
  enrollmentId: z.uuid(),
  action: z.enum(["pause", "resume", "stop"]),
});

export async function enrollmentAction(
  input: z.infer<typeof enrollmentActionSchema>,
): Promise<ActionResult<{ message: string }>> {
  const parsed = enrollmentActionSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };

  const data = await scoped();
  const result = await actOnEnrollment(
    data,
    parsed.data.enrollmentId,
    parsed.data.action,
  );
  if (!result.ok) return { ok: false, error: result.message };

  revalidatePath(CAMPAIGNS_PATH);
  revalidatePath("/leads");
  return { ok: true, data: { message: result.message } };
}

/* -------------------------------------------------------------------------
 * The operator's queues — `/drafts` and `/tasks`
 * ---------------------------------------------------------------------- */

const messageSchema = z.object({ messageId: z.uuid() });

const approveSchema = messageSchema.extend({
  subject: z.string().trim().min(1, "The subject cannot be empty.").max(500),
  bodyText: z.string().trim().min(1, "The message cannot be empty.").max(20_000),
});

/**
 * Approve a sequence step and hand it to the sending engine.
 *
 * Writes `approvedBy`, which is what lets it past Phase 4's auto-send gate —
 * `DECISIONS.md` D25: a draft a person read and signed off on is not an
 * auto-send, and `autoSendDecision` says as much in its own refusal. Every
 * other check (§3.2 suppression, §3.3 cap, window, kill switch) still applies,
 * because they run inside `message.send` immediately before the API call.
 */
export async function approveAndSendAction(
  input: z.infer<typeof approveSchema>,
): Promise<ActionResult<{ message: string }>> {
  const parsed = approveSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid request." };
  }

  const session = await requireSession();
  const data = scopedDb(session.workspaceId, { userId: session.userId });

  const message = await data.messages.findById(parsed.data.messageId);
  if (!message) return { ok: false, error: "That draft no longer exists." };
  if (message.status !== "draft") {
    return { ok: false, error: "That draft has already been sent or cancelled." };
  }
  if (message.channel !== "email") {
    return {
      ok: false,
      error: "This is a manual step. Send it yourself from Tasks and log it there.",
    };
  }

  await data.messages.update(
    parsed.data.messageId,
    {
      subject: parsed.data.subject,
      bodyText: parsed.data.bodyText,
      status: "scheduled",
      scheduledAt: new Date(),
      approvedBy: session.userId,
      approvedAt: new Date(),
      error: null,
      skipReason: null,
    },
    "message.approved",
  );

  await completeOpenTasks(data, parsed.data.messageId);

  await data.activities.insert(
    {
      leadId: message.leadId,
      actor: "user",
      type: "message_approved",
      summary: "Draft approved and queued to send.",
      metadata: { messageId: parsed.data.messageId },
    },
    "message.approved",
  );

  await enqueueMessageSend({
    workspaceId: session.workspaceId,
    messageId: parsed.data.messageId,
  });

  revalidatePath("/drafts");
  return { ok: true, data: { message: "Approved. It goes out on the next send tick." } };
}

export async function skipStepAction(
  input: z.infer<typeof messageSchema>,
): Promise<ActionResult<{ message: string }>> {
  const parsed = messageSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };

  const data = await scoped();
  const result = await skipStep(data, parsed.data.messageId);
  if (!result.ok) return { ok: false, error: result.message };

  revalidatePath("/drafts");
  revalidatePath("/tasks");
  return { ok: true, data: { message: result.message } };
}

export async function markManualSentAction(
  input: z.infer<typeof messageSchema>,
): Promise<ActionResult<{ message: string }>> {
  const parsed = messageSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };

  const data = await scoped();
  const result = await markManualSent(data, parsed.data.messageId);
  if (!result.ok) return { ok: false, error: result.message };

  revalidatePath("/tasks");
  return { ok: true, data: { message: result.message } };
}

const taskSchema = z.object({ taskId: z.uuid() });

/** Clears a task the operator has dealt with outside the app. */
export async function completeTaskAction(
  input: z.infer<typeof taskSchema>,
): Promise<ActionResult<{ message: string }>> {
  const parsed = taskSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };

  const data = await scoped();
  const updated = await data.tasks.update(
    parsed.data.taskId,
    { completedAt: new Date() },
    "task.completed",
  );
  if (!updated) return { ok: false, error: "That task no longer exists." };

  revalidatePath("/tasks");
  return { ok: true, data: { message: "Done." } };
}

/** The review task is done once the draft it pointed at has been approved. */
async function completeOpenTasks(
  data: Awaited<ReturnType<typeof scoped>>,
  messageId: string,
): Promise<void> {
  const open = await data.tasks.findMany({
    where: (t) => and(eq(t.messageId, messageId), isNull(t.completedAt)),
  });
  for (const task of open) {
    await data.tasks.update(task.id, { completedAt: new Date() }, "task.completed");
  }
}
