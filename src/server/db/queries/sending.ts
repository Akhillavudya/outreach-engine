import "server-only";

import { and, eq, isNotNull, lt, ne, or, sql } from "drizzle-orm";
import { inArray } from "drizzle-orm";

import { uuidv7 } from "@/lib/uuid";

import { db } from "../index";
import { dailySendCounters, mailboxes, messages } from "../schema";

/**
 * The two writes in the send path that a workspace-scoped ORM call cannot
 * express — `PLAN.md` §2 permits raw SQL "in clearly named repository
 * functions under `src/server/db/queries/`".
 *
 * Tenancy is carried by hand here, as in the sibling files: **every statement
 * filters `workspaceId`**, and the id is a required parameter rather than
 * something derived from the row being touched.
 */

export interface SlotReservation {
  granted: boolean;
  /** Sends already counted today, after this call. */
  sentCount: number;
  limit: number;
}

/**
 * Consumes one send from a mailbox's daily allowance.
 *
 * §3.3: "Per-mailbox daily cap enforced by an atomic counter row
 * (`SELECT ... FOR UPDATE` on `daily_send_counters`), not by counting
 * messages."
 *
 * The counter row is what enforces the cap here, exactly as required, but the
 * lock is taken by `INSERT … ON CONFLICT DO UPDATE … WHERE` rather than by a
 * separate `SELECT FOR UPDATE`. The two give the same guarantee — the conflict
 * path takes the same row-level exclusive lock, and concurrent callers serialise
 * on it — and the single statement is the safer shape for one specific reason:
 *
 * **The lock must not be held across the Gmail API call.** A read-modify-write
 * spanning `SELECT FOR UPDATE` → network → `UPDATE` would keep a transaction
 * open for the duration of an HTTP request, serialising every send from the
 * mailbox behind the slowest one and holding a connection hostage to a timeout.
 * So the slot is reserved first, the send happens outside any transaction, and
 * {@link releaseSendSlot} returns the slot if the send provably did not happen.
 *
 * The consequence is deliberate: a send that fails *ambiguously* keeps its slot.
 * Counting a message that may have gone out is the conservative error.
 *
 * @param date Calendar date in the mailbox's timezone — `YYYY-MM-DD`. Not
 *   derived here, because only the caller knows which zone applies.
 * @param limit Today's ceiling: the lower of the daily cap and the warm-up ramp.
 */
export async function reserveSendSlot(params: {
  workspaceId: string;
  mailboxId: string;
  date: string;
  limit: number;
}): Promise<SlotReservation> {
  const limit = Math.max(0, Math.floor(params.limit));

  // A zero limit has no row to conflict with on the first send of the day, so
  // the upsert below would insert `sent_count = 1` and grant it. Refused here.
  if (limit < 1) {
    return { granted: false, sentCount: await currentCount(params), limit };
  }

  const rows = await db.execute<{ sent_count: number }>(sql`
    insert into ${dailySendCounters} (id, workspace_id, mailbox_id, date, sent_count)
    values (${uuidv7()}, ${params.workspaceId}, ${params.mailboxId}, ${params.date}, 1)
    on conflict (mailbox_id, date) do update
      set sent_count = ${dailySendCounters}.sent_count + 1,
          updated_at = now()
      where ${dailySendCounters}.sent_count < ${limit}
        and ${dailySendCounters}.workspace_id = ${params.workspaceId}
    returning sent_count
  `);

  const sentCount = rows[0]?.sent_count;
  if (sentCount === undefined) {
    // The `where` was false: the cap is already reached. Report the real count
    // so the operator sees "50 of 50", not "refused".
    return { granted: false, sentCount: await currentCount(params), limit };
  }

  return { granted: true, sentCount, limit };
}

/**
 * Returns a slot taken by {@link reserveSendSlot}.
 *
 * Call only when the send provably did not reach Gmail — a rejected request, a
 * check that failed after the reservation. Never after an ambiguous failure:
 * releasing a slot for a message that was in fact delivered lets the mailbox
 * exceed its cap, which is the one thing the counter exists to prevent.
 *
 * Clamped at zero so a double release cannot drive the counter negative and
 * hand the mailbox a free send.
 */
export async function releaseSendSlot(params: {
  workspaceId: string;
  mailboxId: string;
  date: string;
}): Promise<void> {
  await db
    .update(dailySendCounters)
    .set({ sentCount: sql`greatest(${dailySendCounters.sentCount} - 1, 0)` })
    .where(
      and(
        eq(dailySendCounters.workspaceId, params.workspaceId),
        eq(dailySendCounters.mailboxId, params.mailboxId),
        eq(dailySendCounters.date, params.date),
      ),
    );
}

async function currentCount(params: {
  workspaceId: string;
  mailboxId: string;
  date: string;
}): Promise<number> {
  const [row] = await db
    .select({ sentCount: dailySendCounters.sentCount })
    .from(dailySendCounters)
    .where(
      and(
        eq(dailySendCounters.workspaceId, params.workspaceId),
        eq(dailySendCounters.mailboxId, params.mailboxId),
        eq(dailySendCounters.date, params.date),
      ),
    )
    .limit(1);

  return row?.sentCount ?? 0;
}

/** Today's usage for the settings screen. */
export async function sendCountForDate(params: {
  workspaceId: string;
  mailboxId: string;
  date: string;
}): Promise<number> {
  return currentCount(params);
}

/**
 * When this mailbox last consumed a send slot, or `null` if not yet today.
 *
 * This is the spacing signal §3.3's jitter needs — "between sends from the same
 * mailbox". The counter row's `updatedAt` already records it exactly, since it
 * is bumped by {@link reserveSendSlot} and by nothing else, so no column and no
 * migration are needed to know when the mailbox last sent.
 */
export async function lastSlotReservedAt(params: {
  workspaceId: string;
  mailboxId: string;
  date: string;
}): Promise<Date | null> {
  const [row] = await db
    .select({ updatedAt: dailySendCounters.updatedAt })
    .from(dailySendCounters)
    .where(
      and(
        eq(dailySendCounters.workspaceId, params.workspaceId),
        eq(dailySendCounters.mailboxId, params.mailboxId),
        eq(dailySendCounters.date, params.date),
      ),
    )
    .limit(1);

  return row?.updatedAt ?? null;
}

export interface MailboxRef {
  id: string;
  workspaceId: string;
}

/**
 * Mailboxes whose access token is at or past `before` — §5's
 * `mailbox.healthcheck`: "Refresh OAuth tokens before expiry".
 *
 * This is the one read in the send path that deliberately spans workspaces, and
 * it has to: the worker serves every tenant, and a cron job cannot enumerate
 * workspaces it has not been told about. Two things keep it inside §0 rule 9's
 * intent rather than around it —
 *
 *  - it returns **ids only**, no tenant data, so nothing can leak between
 *    workspaces through the result;
 *  - every mutation the healthcheck then performs goes through
 *    `scopedDb(workspaceId)` built from the `workspaceId` returned here, so the
 *    writes are scoped exactly as any other write is.
 *
 * A mailbox with no refresh token cannot be refreshed and is excluded: there is
 * nothing to try, and including it would produce an hourly failure for a row
 * that needs the operator, not a retry.
 */
export function mailboxesDueForRefresh(before: Date): Promise<MailboxRef[]> {
  return db
    .select({ id: mailboxes.id, workspaceId: mailboxes.workspaceId })
    .from(mailboxes)
    .where(
      and(
        isNotNull(mailboxes.encryptedRefreshToken),
        // A disconnected mailbox needs the operator to reconnect it; retrying
        // its dead grant every hour would only fill the log.
        ne(mailboxes.status, "disconnected"),
        or(
          lt(mailboxes.tokenExpiresAt, before),
          // A mailbox that has never held an access token still needs one.
          sql`${mailboxes.tokenExpiresAt} is null`,
        ),
      ),
    )
    .orderBy(mailboxes.createdAt);
}

export interface MailboxHealthSummary {
  total: number;
  healthy: number;
  degraded: number;
  disconnected: number;
}

/**
 * Mailbox counts by status, for `/api/health` — §2: "health endpoint reporting
 * DB + queue + mailbox status".
 *
 * Counts only, across every workspace. Like {@link mailboxesDueForRefresh} this
 * deliberately spans tenants because the probe answers for the deployment, not
 * for a signed-in operator; unlike it, this returns no ids at all, so there is
 * nothing here that could identify a workspace to another.
 */
export async function mailboxHealthSummary(): Promise<MailboxHealthSummary> {
  const [row] = await db
    .select({
      total: sql<number>`count(*)::int`,
      healthy: sql<number>`count(*) filter (where ${mailboxes.status} = 'healthy')::int`,
      degraded: sql<number>`count(*) filter (where ${mailboxes.status} = 'degraded')::int`,
      disconnected: sql<number>`count(*) filter (where ${mailboxes.status} = 'disconnected')::int`,
    })
    .from(mailboxes);

  return row ?? { total: 0, healthy: 0, degraded: 0, disconnected: 0 };
}

/**
 * Moves a message from a pending state to `queued`, and only from a pending
 * state.
 *
 * §0 rule 7: "Every background job is idempotent. Assume it will run twice."
 * A duplicate `message.send` job — a redelivery, a retry after an ambiguous
 * worker crash — must not send the same cold email twice. `messages.idempotencyKey`
 * stops a *second row* being created; this stops the *same row* being sent
 * twice, by making the transition itself the claim.
 *
 * @returns The message id when this caller won the claim, `null` when the row
 *   was already claimed, already sent, or does not belong to this workspace.
 */
export async function claimMessageForSend(params: {
  workspaceId: string;
  messageId: string;
}): Promise<string | null> {
  const claimed = await db
    .update(messages)
    .set({ status: "queued", updatedAt: new Date() })
    .where(
      and(
        eq(messages.id, params.messageId),
        eq(messages.workspaceId, params.workspaceId),
        inArray(messages.status, ["draft", "scheduled"]),
      ),
    )
    .returning({ id: messages.id });

  return claimed[0]?.id ?? null;
}

/**
 * Puts a claimed message back so it can be attempted again.
 *
 * Used when a check fails between the claim and the send: the message was never
 * going to go out on this tick, and leaving it `queued` would make it invisible
 * to a later attempt.
 */
export async function releaseMessageClaim(params: {
  workspaceId: string;
  messageId: string;
}): Promise<void> {
  await db
    .update(messages)
    .set({ status: "scheduled", updatedAt: new Date() })
    .where(
      and(
        eq(messages.id, params.messageId),
        eq(messages.workspaceId, params.workspaceId),
        eq(messages.status, "queued"),
      ),
    );
}
