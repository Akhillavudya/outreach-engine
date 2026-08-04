import "server-only";

import { and, eq } from "drizzle-orm";

import { db } from "../index";
import { webhookEvents } from "../schema";

/**
 * The inbound-webhook ledger — `PLAN.md` §4: "`webhookEvents` — provider,
 * externalId (unique), payload, processedAt, error — idempotency guard for all
 * inbound webhooks."
 *
 * This is the one table that is deliberately **not** workspace-scoped, so it
 * cannot be reached through `scopedDb` and its access lives here instead, in
 * the directory §2 sanctions for repository SQL.
 *
 * The reason is timing. The guard has to be effective at the moment of receipt,
 * and at that moment the request is a string of bytes from the open internet: it
 * has been signature-checked, but nothing in it has been resolved to a tenant
 * yet. A scoped table would need the workspace before it could store the fact
 * that the delivery arrived — which is precisely the window a replay would slip
 * through.
 */

export const CALCOM_PROVIDER = "cal_com";

export interface ClaimedWebhook {
  id: string;
  /** False when this delivery was already recorded — the replay case. */
  claimed: boolean;
}

/**
 * Records a delivery, or reports that it was already recorded.
 *
 * **This single statement is §8 Phase 8's "a replayed webhook creates exactly
 * one meeting".** `on conflict do nothing` makes the unique index the arbiter:
 * two concurrent deliveries of the same event race into the same index and
 * exactly one of them comes back with a row. A `select` followed by an `insert`
 * would let both pass, which is the check-then-write §0 rule 7 forbids by name.
 *
 * A replay returns the *existing* row's id rather than nothing, so the caller
 * can log which delivery it was rejecting instead of reporting a bare duplicate.
 */
export async function claimWebhookEvent(input: {
  provider: string;
  externalId: string;
  payload: unknown;
}): Promise<ClaimedWebhook> {
  const inserted = await db
    .insert(webhookEvents)
    .values({
      provider: input.provider,
      externalId: input.externalId,
      payload: input.payload,
    })
    .onConflictDoNothing({
      target: [webhookEvents.provider, webhookEvents.externalId],
    })
    .returning({ id: webhookEvents.id });

  const row = inserted[0];
  if (row) return { id: row.id, claimed: true };

  const existing = await db
    .select({ id: webhookEvents.id })
    .from(webhookEvents)
    .where(
      and(
        eq(webhookEvents.provider, input.provider),
        eq(webhookEvents.externalId, input.externalId),
      ),
    )
    .limit(1);

  const found = existing[0];
  if (!found) {
    // Neither inserted nor found: the row was deleted between the two
    // statements, which nothing in this codebase does. Reported rather than
    // guessed at, because silently retrying would defeat the guard.
    throw new Error(
      `webhook ${input.provider}/${input.externalId} could neither be claimed nor found`,
    );
  }

  return { id: found.id, claimed: false };
}

export interface StoredWebhook {
  id: string;
  provider: string;
  externalId: string;
  payload: unknown;
  processedAt: Date | null;
}

/** Reads one claimed delivery back for the worker that was handed its id. */
export async function getWebhookEvent(id: string): Promise<StoredWebhook | null> {
  const rows = await db
    .select({
      id: webhookEvents.id,
      provider: webhookEvents.provider,
      externalId: webhookEvents.externalId,
      payload: webhookEvents.payload,
      processedAt: webhookEvents.processedAt,
    })
    .from(webhookEvents)
    .where(eq(webhookEvents.id, id))
    .limit(1);

  return rows[0] ?? null;
}

/**
 * Marks a delivery finished.
 *
 * `processedAt` is set whether or not the handler succeeded, and the failure
 * goes in `error` alongside it. A row left unprocessed forever would be
 * indistinguishable from one still in flight, and the partial index on
 * `processed_at is null` exists to find genuinely stuck deliveries — not to
 * accumulate every payload this system has ever declined to act on.
 */
export async function markWebhookProcessed(
  id: string,
  error: string | null = null,
): Promise<void> {
  await db
    .update(webhookEvents)
    .set({ processedAt: new Date(), error })
    .where(eq(webhookEvents.id, id));
}
