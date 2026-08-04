import { and, desc, eq, isNotNull } from "drizzle-orm";

import type { ScopedDb } from "@/server/db/scoped";
import type { TenantRow } from "@/server/db/tenancy";
import { isUniqueViolation } from "@/server/leads/repository";

import type { BounceReport } from "./bounce";
import type { InboundMessage } from "./parse";

/**
 * Deciding which lead an inbound message belongs to — `PLAN.md` §5
 * `mailbox.sync`: "Match inbound messages to threads".
 *
 * ## Matching is also the privacy boundary
 *
 * This sync reads the operator's **real mailbox**. Their accountant, their
 * landlord and their mother are in there, and none of that may end up in this
 * database. Nothing is stored for a message that does not resolve to a lead
 * this workspace already has — the resolution below *is* the filter, which is
 * why it stops at "no match" rather than falling back to creating a lead from
 * the sender. See `DECISIONS.md` D33.
 *
 * The strategies run in confidence order. The thread is the strongest signal
 * because we put the message in that thread ourselves; the sender's address is
 * the weakest, and is there for the case where someone replies from
 * `sam@acme.com` to mail we sent to `s.patel@acme.com`.
 */

export type MatchStrategy =
  | "thread"
  | "outbound_message"
  | "bounce_recipient"
  | "sender_email";

export interface Match {
  leadId: string;
  /** The `threads` row, created here if this is the thread's first inbound. */
  threadId: string;
  strategy: MatchStrategy;
  /** The outbound message this is a reply to, when it can be identified. */
  messageId: string | null;
}

/**
 * Resolves an inbound message to a lead, or refuses.
 *
 * @param bounce Present when the message is a delivery failure report; its
 *   failed recipient is a far better key than the daemon that sent it.
 */
export async function matchInbound(
  data: ScopedDb,
  message: InboundMessage,
  bounce: BounceReport | null = null,
): Promise<Match | null> {
  // 1. A thread we have already matched once.
  const existingThread = await data.threads.findFirst({
    where: (t) => eq(t.providerThreadId, message.providerThreadId),
  });

  if (existingThread?.leadId) {
    await touchThread(data, existingThread, message);
    return {
      leadId: existingThread.leadId,
      threadId: existingThread.id,
      strategy: "thread",
      messageId: await lastOutboundInThread(data, message.providerThreadId),
    };
  }

  // 2. A message we sent, in this thread. This is the ordinary first reply:
  //    `deliver()` stored `providerThreadId` on the row when Gmail accepted it.
  const outbound = await data.messages.findFirst({
    where: (t) =>
      and(
        eq(t.providerThreadId, message.providerThreadId),
        eq(t.direction, "outbound"),
      ),
    orderBy: (t) => desc(t.sentAt),
  });

  if (outbound) {
    const thread = await upsertThread(data, message, outbound.leadId, existingThread);
    return {
      leadId: outbound.leadId,
      threadId: thread.id,
      strategy: "outbound_message",
      messageId: outbound.id,
    };
  }

  // 3. A bounce. The daemon's own address is useless; the failed recipient is
  //    the lead. Gmail also gives bounces a thread of their own often enough
  //    that step 2 cannot be relied on here.
  if (bounce?.recipient) {
    const lead = await leadByEmail(data, bounce.recipient);
    if (lead) {
      const thread = await upsertThread(data, message, lead.id, existingThread);
      return {
        leadId: lead.id,
        threadId: thread.id,
        strategy: "bounce_recipient",
        messageId: await lastOutboundToLead(data, lead.id),
      };
    }
  }

  // 4. The sender is a lead we know, in a thread we do not. A forwarded
  //    conversation, or a reply from a personal address.
  if (message.fromEmail) {
    const lead = await leadByEmail(data, message.fromEmail);
    if (lead) {
      const thread = await upsertThread(data, message, lead.id, existingThread);
      return {
        leadId: lead.id,
        threadId: thread.id,
        strategy: "sender_email",
        messageId: await lastOutboundToLead(data, lead.id),
      };
    }
  }

  return null;
}

/** Case-insensitive by column type: `leads.email` is `citext` (§4). */
async function leadByEmail(
  data: ScopedDb,
  email: string,
): Promise<TenantRow<"leads"> | undefined> {
  return data.leads.findFirst({ where: (t) => eq(t.email, email) });
}

async function lastOutboundInThread(
  data: ScopedDb,
  providerThreadId: string,
): Promise<string | null> {
  const row = await data.messages.findFirst({
    where: (t) =>
      and(eq(t.providerThreadId, providerThreadId), eq(t.direction, "outbound")),
    orderBy: (t) => desc(t.sentAt),
  });
  return row?.id ?? null;
}

/**
 * The most recent thing we sent this lead.
 *
 * Attribution, not decoration: without it a bounce or an out-of-thread reply
 * appears on the timeline attached to nothing, and Phase 9 cannot say which
 * sequence step produced it.
 */
async function lastOutboundToLead(data: ScopedDb, leadId: string): Promise<string | null> {
  const row = await data.messages.findFirst({
    where: (t) =>
      and(eq(t.leadId, leadId), eq(t.direction, "outbound"), isNotNull(t.sentAt)),
    orderBy: (t) => desc(t.sentAt),
  });
  return row?.id ?? null;
}

/**
 * Creates or updates the `threads` row for this conversation.
 *
 * Nothing wrote this table before Phase 7 — §4 defines it and Phase 5 stored the
 * provider thread id on `messages` instead. Writing it now is what makes the
 * *second* reply in a conversation a single indexed lookup rather than a scan of
 * every message we have ever sent.
 *
 * The unique index on `(workspaceId, providerThreadId)` carries the idempotency
 * (§0 rule 7): two sync passes racing on the same new thread collide, and the
 * loser reads the winner's row.
 */
async function upsertThread(
  data: ScopedDb,
  message: InboundMessage,
  leadId: string,
  existing: TenantRow<"threads"> | undefined,
): Promise<TenantRow<"threads">> {
  if (existing) {
    // A thread row with no lead — written by an earlier pass that could not
    // match — is adopted now that we know who it belongs to.
    const updated = await data.threads.update(
      existing.id,
      { leadId, lastMessageAt: message.receivedAt },
      "thread.matched",
    );
    return updated ?? existing;
  }

  try {
    return await data.threads.insert(
      {
        providerThreadId: message.providerThreadId,
        leadId,
        subject: message.subject,
        lastMessageAt: message.receivedAt,
      },
      "thread.create",
    );
  } catch (cause) {
    if (!isUniqueViolation(cause)) throw cause;

    const raced = await data.threads.findFirst({
      where: (t) => eq(t.providerThreadId, message.providerThreadId),
    });
    if (!raced) throw cause;
    return raced;
  }
}

/** Keeps `lastMessageAt` honest without rewriting the subject of a live thread. */
async function touchThread(
  data: ScopedDb,
  thread: TenantRow<"threads">,
  message: InboundMessage,
): Promise<void> {
  const known = thread.lastMessageAt?.getTime() ?? 0;
  if (known >= message.receivedAt.getTime()) return;

  await data.threads.update(
    thread.id,
    { lastMessageAt: message.receivedAt },
    "thread.touched",
  );
}
