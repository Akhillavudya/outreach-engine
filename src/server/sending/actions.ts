"use server";

import { revalidatePath } from "next/cache";
import { eq } from "drizzle-orm";
import { z } from "zod";

import { requireSession } from "@/server/auth";
import { GoogleAuthError } from "@/server/clients/google";
import { open } from "@/server/crypto/aes";
import {
  getWorkspaceSendingContext,
  setSendingPaused,
  updateWorkspaceSettings,
} from "@/server/db/queries/workspace";
import { scopedDb } from "@/server/db/scoped";
import { enqueueMessageSend } from "@/server/jobs/queue";

import { disconnectMailbox } from "./connect";
import { MailboxError, googleOAuth, type Mailbox } from "./mailbox";
import { isValidTimeZone } from "./zone";

/**
 * The settings screen's entry points — `PLAN.md` §8 Phase 5's operator-facing
 * half: mailbox connect, daily cap, sending window, warm-up, kill switch, and
 * §3.2's mandatory postal address.
 *
 * Same shape as `src/server/ai/actions.ts`: authenticate, validate, delegate,
 * return a sentence rather than an exception. Nothing here decides sending
 * policy — that lives in `./checks.ts` and `./warmup.ts`, where the worker can
 * reach it without going through a React action.
 */

export type ActionResult<T = unknown> = ({ ok: true } & T) | { ok: false; error: string };

const SETTINGS_PATH = "/settings";

function explain(cause: unknown): string {
  if (cause instanceof MailboxError) return cause.message;
  if (cause instanceof GoogleAuthError) return cause.message;
  return "That did not work. Try again, and check the worker logs if it keeps failing.";
}

/* -------------------------------------------------------------------------
 * §3.3 — the kill switch
 * ---------------------------------------------------------------------- */

const pauseSchema = z.object({ paused: z.boolean() });

/**
 * §3.3: "A global kill switch that halts all sending, respected by the worker
 * within one tick."
 *
 * One column, read at the top of every `message.send` rather than cached, which
 * is what makes "within one tick" true — see `evaluateSendChecks`. Nothing here
 * cancels queued jobs: they run, find the switch thrown, and record `skipped`
 * with `kill_switch`. That is deliberate. §5 forbids silent drops, and an
 * operator who pauses at 11:00 needs to see afterwards exactly what did not go
 * out and why.
 */
export async function setKillSwitchAction(
  input: z.infer<typeof pauseSchema>,
): Promise<ActionResult> {
  const parsed = pauseSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };

  const session = await requireSession();
  await setSendingPaused(session.workspaceId, parsed.data.paused);

  revalidatePath(SETTINGS_PATH);
  return { ok: true };
}

/* -------------------------------------------------------------------------
 * §3.2 — the workspace's postal address
 * ---------------------------------------------------------------------- */

const workspaceSchema = z.object({
  /**
   * CAN-SPAM requires a physical address; a PO box is acceptable, an empty
   * string is not. Length-capped because it lands in the footer of every email.
   */
  postalAddress: z.string().trim().min(5).max(500),
  timezone: z.string().trim().min(1).max(64),
});

/**
 * §3.2: "Physical postal address in the footer (required by CAN-SPAM)."
 *
 * Sending is *blocked* without this — `composeEmail` throws `FooterError` —
 * so this action is on the critical path for a workspace that has never sent.
 */
export async function updateWorkspaceSendingAction(
  input: z.infer<typeof workspaceSchema>,
): Promise<ActionResult> {
  const parsed = workspaceSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "A postal address is required in every email. Enter a full street address.",
    };
  }
  if (!isValidTimeZone(parsed.data.timezone)) {
    return { ok: false, error: `“${parsed.data.timezone}” is not a known time zone.` };
  }

  const session = await requireSession();
  await updateWorkspaceSettings(session.workspaceId, {
    postalAddress: parsed.data.postalAddress,
    timezone: parsed.data.timezone,
  });

  revalidatePath(SETTINGS_PATH);
  return { ok: true };
}

/* -------------------------------------------------------------------------
 * §3.3 — per-mailbox sending policy
 * ---------------------------------------------------------------------- */

const mailboxSchema = z
  .object({
    mailboxId: z.uuid(),
    /**
     * Capped at 200. §3.3's default is 50 and the warm-up ramp reaches it in
     * nine days; a four-figure cap on one Gmail mailbox is not a configuration,
     * it is a way to get the domain blocked.
     */
    dailyCap: z.coerce.number().int().min(0).max(200),
    /** Minutes from midnight, in the mailbox's own zone. */
    windowStart: z.coerce.number().int().min(0).max(1439),
    windowEnd: z.coerce.number().int().min(1).max(1440),
    /** ISO weekdays, 1 = Monday. */
    sendingDays: z.array(z.coerce.number().int().min(1).max(7)).min(1).max(7),
    timezone: z.string().trim().min(1).max(64),
  })
  .refine((v) => v.windowStart < v.windowEnd, {
    path: ["windowEnd"],
    message: "The window must end after it starts.",
  });

export async function updateMailboxAction(
  input: z.input<typeof mailboxSchema>,
): Promise<ActionResult> {
  const parsed = mailboxSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "Those sending settings are not valid.",
    };
  }
  if (!isValidTimeZone(parsed.data.timezone)) {
    return { ok: false, error: `“${parsed.data.timezone}” is not a known time zone.` };
  }

  const session = await requireSession();
  const data = scopedDb(session.workspaceId, { userId: session.userId });

  const updated = await data.mailboxes.update(
    parsed.data.mailboxId,
    {
      dailyCap: parsed.data.dailyCap,
      windowStart: parsed.data.windowStart,
      windowEnd: parsed.data.windowEnd,
      // Sorted and deduplicated so the stored value reads the same as the UI
      // shows it, whatever order the checkboxes were clicked in.
      sendingDays: [...new Set(parsed.data.sendingDays)].sort((a, b) => a - b),
      timezone: parsed.data.timezone,
    },
    "mailbox.settings_updated",
  );
  if (!updated) return { ok: false, error: "That mailbox no longer exists." };

  revalidatePath(SETTINGS_PATH);
  return { ok: true };
}

const warmupSchema = z.object({
  mailboxId: z.uuid(),
  /** `true` starts the ramp from now; `false` declares the mailbox established. */
  warming: z.boolean(),
});

/**
 * §3.3: "Warm-up ramp for new mailboxes: day 1 = 10 sends, +5/day until cap."
 *
 * The ramp is computed from `warmupStartedAt` on every send, so this action
 * writes a timestamp rather than a limit — there is no number here to raise.
 * Clearing it means "this mailbox has been sending for years, use the full
 * cap", which is a claim only the operator can make.
 */
export async function setWarmupAction(
  input: z.infer<typeof warmupSchema>,
): Promise<ActionResult> {
  const parsed = warmupSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };

  const session = await requireSession();
  const data = scopedDb(session.workspaceId, { userId: session.userId });

  const updated = await data.mailboxes.update(
    parsed.data.mailboxId,
    { warmupStartedAt: parsed.data.warming ? new Date() : null },
    parsed.data.warming ? "mailbox.warmup_started" : "mailbox.warmup_cleared",
  );
  if (!updated) return { ok: false, error: "That mailbox no longer exists." };

  revalidatePath(SETTINGS_PATH);
  return { ok: true };
}

const disconnectSchema = z.object({ mailboxId: z.uuid() });

/**
 * Forgets the credentials here and asks Google to forget the grant.
 *
 * The row survives — see `disconnectMailbox`. Every sent message points at it,
 * and deleting it would erase the record of what went out from an address the
 * operator used for months.
 */
export async function disconnectMailboxAction(
  input: z.infer<typeof disconnectSchema>,
): Promise<ActionResult> {
  const parsed = disconnectSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };

  const session = await requireSession();
  const data = scopedDb(session.workspaceId, { userId: session.userId });

  try {
    await disconnectMailbox(
      data,
      parsed.data.mailboxId,
      async (token) => {
        await googleOAuth().revoke(token);
      },
      decryptRefreshToken,
    );
  } catch (cause) {
    // `not_configured` is not a reason to refuse: the credentials still need
    // clearing even if the app can no longer talk to Google to say so.
    if (!(cause instanceof MailboxError && cause.kind === "not_configured")) {
      return { ok: false, error: explain(cause) };
    }
  }

  revalidatePath(SETTINGS_PATH);
  return { ok: true };
}

/**
 * Opens the stored refresh token so it can be revoked.
 *
 * Returns `null` rather than throwing on a ciphertext that will not open: a
 * rotated `ENCRYPTION_KEY` leaves rows that cannot be decrypted, and the
 * operator must still be able to disconnect the mailbox.
 */
function decryptRefreshToken(mailbox: Mailbox): string | null {
  if (!mailbox.encryptedRefreshToken) return null;
  try {
    return open(mailbox.encryptedRefreshToken, `mailbox:${mailbox.id}:refresh`);
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------
 * Sending an approved draft
 * ---------------------------------------------------------------------- */

const sendDraftSchema = z.object({ generationId: z.uuid() });

/**
 * What is actually stored in `ai_generations.output`.
 *
 * The column is `jsonb`, so it is untyped on the way back and gets a schema
 * like any other boundary. `approvedSubject` / `approvedBody` are written by
 * `acceptDraftAction` *beside* the generated text rather than over it, which is
 * what keeps edit distance recomputable — so the approved text is preferred
 * here and the generated text is the fallback for a draft accepted unchanged.
 */
const storedOutputSchema = z
  .object({
    subject: z.string().optional(),
    body: z.string().optional(),
    approvedSubject: z.string().optional(),
    approvedBody: z.string().optional(),
  })
  .loose();

/**
 * Turns an approved draft into a queued message — the manual send path.
 *
 * Phase 6's `enrollment.tick` is what will create messages in volume; this is
 * the single-message path that makes Phase 5 usable on its own, and it is what
 * the operator uses for a one-off.
 *
 * Idempotent through `messages.idempotencyKey`: the key is derived from the
 * generation, so pressing Send twice conflicts on the unique index instead of
 * writing a second row (§0 rule 7). Nothing here checks the sending rules —
 * the worker applies the whole chain immediately before the API call, which is
 * where §3.2 requires the suppression check to happen.
 */
export async function sendDraftAction(
  input: z.infer<typeof sendDraftSchema>,
): Promise<ActionResult<{ messageId: string; queued: boolean }>> {
  const parsed = sendDraftSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };

  const session = await requireSession();
  const data = scopedDb(session.workspaceId, { userId: session.userId });

  const generation = await data.aiGenerations.findById(parsed.data.generationId);
  if (!generation) return { ok: false, error: "That draft no longer exists." };
  if (generation.accepted !== true) {
    return { ok: false, error: "Approve the draft before sending it." };
  }
  if (!generation.leadId) {
    return { ok: false, error: "That draft is no longer attached to a lead." };
  }

  const workspace = await getWorkspaceSendingContext(session.workspaceId);
  if (!workspace.postalAddress) {
    return {
      ok: false,
      error:
        "Add a postal address in Settings first — every email has to carry one, and sending is blocked without it.",
    };
  }

  const output = storedOutputSchema.safeParse(generation.output);
  const subject = output.success
    ? (output.data.approvedSubject ?? output.data.subject)
    : undefined;
  const body = output.success
    ? (output.data.approvedBody ?? output.data.body)
    : undefined;
  if (!subject || !body) {
    return { ok: false, error: "That draft has no subject or body to send." };
  }

  const idempotencyKey = `generation:${generation.id}`;
  const existing = await data.messages.findFirst({
    where: (t) => eq(t.idempotencyKey, idempotencyKey),
  });

  const message =
    existing ??
    (await data.messages.insert(
      {
        leadId: generation.leadId,
        channel: "email",
        direction: "outbound",
        // `scheduled`, not `queued`: `claimMessageForSend` is what moves it to
        // `queued`, and pre-empting that would make the claim unwinnable.
        status: "scheduled",
        subject,
        bodyText: body,
        scheduledAt: new Date(),
        aiGenerationId: generation.id,
        approvedBy: session.userId,
        approvedAt: new Date(),
        idempotencyKey,
      },
      "message.queued",
    ));

  if (existing && existing.status !== "scheduled" && existing.status !== "draft") {
    return {
      ok: false,
      error:
        existing.status === "sent"
          ? "That draft has already been sent."
          : `That draft is already ${existing.status}.`,
    };
  }

  try {
    await enqueueMessageSend({ workspaceId: session.workspaceId, messageId: message.id });
  } catch {
    // The row exists and is `scheduled`, so nothing is lost — but the operator
    // must know it is not going anywhere until the queue is reachable.
    return {
      ok: false,
      error:
        "The message is saved but could not be queued — the worker's database connection is down. It will send once the queue is reachable.",
    };
  }

  await data.activities.insert(
    {
      leadId: generation.leadId,
      actor: "user",
      type: "email_queued",
      summary: `Queued for sending — ${subject}`,
      metadata: { messageId: message.id, generationId: generation.id },
    },
    "message.queued",
  );

  revalidatePath("/drafts");
  revalidatePath(SETTINGS_PATH);
  return { ok: true, messageId: message.id, queued: true };
}
