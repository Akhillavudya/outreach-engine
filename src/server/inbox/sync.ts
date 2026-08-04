import { sql } from "drizzle-orm";

import { stopOnBounce } from "@/server/campaigns/stop";
import {
  createGmailReadClient,
  GmailError,
  type GmailMessageRef,
  type GmailReadClient,
} from "@/server/clients/google";
import {
  GMAIL_READ_SCOPE,
  mailboxesForSync,
  softBounceCount,
} from "@/server/db/queries/inbox";
import { scopedDb, SYSTEM_ACTOR, type ScopedDb } from "@/server/db/scoped";
import type { TenantRow } from "@/server/db/tenancy";
import { emailDomain } from "@/server/leads/normalise";
import { isUniqueViolation } from "@/server/leads/repository";
import { hashEmail } from "@/server/leads/suppression";
import { errorFields, logger } from "@/server/observability/log";
import { accessTokenFor, type Mailbox } from "@/server/sending/mailbox";

import { applyIntent } from "./apply";
import {
  describeBounce,
  detectBounce,
  SOFT_BOUNCE_LIMIT,
  type BounceReport,
} from "./bounce";
import { matchInbound, type Match } from "./match";
import { detectAutoReply, parseInboundMessage, type InboundMessage } from "./parse";

/**
 * `mailbox.sync` — `PLAN.md` §5, on a two-minute cron:
 *
 * "Gmail History API delta sync from stored `historyId`. Match inbound messages
 * to threads → create `replies`, detect bounces from DSN messages. Fan out to
 * `reply.classify`. Full re-sync fallback if the history ID has expired."
 *
 * ## The cursor is written last, on purpose
 *
 * §0 rule 7 wants idempotence, and the cheap way to get it here would be to
 * store the new `historyId` as soon as Gmail returns it. That is wrong in the
 * one direction that matters: a crash between storing the cursor and storing
 * the replies loses the replies **permanently**, because the delta they were in
 * has already been consumed. Writing the cursor after the page is processed
 * means a crash re-processes instead — and re-processing is free, because
 * `replies.providerMessageId` is unique and the conflict is absorbed.
 *
 * ## Nothing unmatched is stored
 *
 * This reads the operator's real mailbox. `matchInbound` is the filter; a
 * message that does not resolve to an existing lead is counted and dropped.
 * See `DECISIONS.md` D33.
 *
 * Free of Next.js imports so the worker can call it directly, and `now` is a
 * parameter throughout so the integration tests can drive it on a simulated
 * clock — the same discipline `campaigns/tick.ts` follows.
 */

export interface SyncDeps {
  now?: Date;
  /** Injected in tests. Defaults to the real Gmail read client. */
  gmail?: GmailReadClient;
  /**
   * A reply was stored and needs an intent. The worker enqueues
   * `reply.classify`; the integration tests classify inline.
   */
  onReplyStored?: (input: {
    workspaceId: string;
    replyId: string;
    leadId: string;
  }) => Promise<void>;
  /** Ceiling on messages fetched per mailbox per pass. */
  maxMessages?: number;
}

export type SyncSkipReason = "no_read_scope" | "token_unavailable";

export interface MailboxSyncResult {
  mailboxId: string;
  /** Messages fetched from Gmail this pass. */
  fetched: number;
  repliesStored: number;
  bouncesHandled: number;
  /** Fetched, resolved to no lead, and dropped. */
  discarded: number;
  /** Already stored by an earlier pass. */
  duplicates: number;
  /** The cursor had expired and the mailbox was re-synced from a search. */
  resynced: boolean;
  skipped: SyncSkipReason | null;
}

export interface SyncResult {
  mailboxes: MailboxSyncResult[];
  errored: number;
}

/**
 * A first sync — or one after the cursor expired — looks back this far.
 *
 * Two days covers the gap created by reconnecting the mailbox for the new
 * scope. Seven days after an expiry, because an expired cursor means the worker
 * has been down long enough for Gmail to forget, and a longer window is the
 * only way to recover the replies from that outage.
 */
const CATCH_UP_QUERY = "in:inbox newer_than:2d";
const RESYNC_QUERY = "in:anywhere newer_than:7d";

/** Per mailbox, per pass. A backlog drains over several ticks rather than one. */
const DEFAULT_MAX_MESSAGES = 200;

/** Gmail labels that mean "this is our own mail, not someone else's". */
const OUTBOUND_LABELS = new Set(["SENT", "DRAFT", "CHAT"]);

/**
 * One pass over every workspace's syncable mailboxes.
 *
 * A failing mailbox logs and the loop continues — the posture
 * `mailbox-healthcheck.ts` and `campaigns/tick.ts` already take. One dead grant
 * must not stop another tenant's replies from arriving.
 */
export async function runMailboxSync(deps: SyncDeps = {}): Promise<SyncResult> {
  const candidates = await mailboxesForSync();
  const results: MailboxSyncResult[] = [];
  let errored = 0;

  for (const ref of candidates) {
    // Ids only crossed the tenant boundary; every write below is scoped.
    const data = scopedDb(ref.workspaceId, SYSTEM_ACTOR);
    const mailbox = await data.mailboxes.findById(ref.id);
    if (!mailbox) continue;

    try {
      results.push(await syncMailbox(data, mailbox, deps));
    } catch (cause) {
      errored += 1;
      logger.error("mailbox failed", {
        job: "mailbox.sync",
        mailboxId: ref.id,
        workspaceId: ref.workspaceId,
        cause,
        ...errorFields(cause),
      });
    }
  }

  return { mailboxes: results, errored };
}

/** Whether the stored grant can read mail at all. */
export function canSync(mailbox: Pick<Mailbox, "grantedScopes">): boolean {
  return (mailbox.grantedScopes ?? "").split(/\s+/).includes(GMAIL_READ_SCOPE);
}

export async function syncMailbox(
  data: ScopedDb,
  mailbox: Mailbox,
  deps: SyncDeps = {},
): Promise<MailboxSyncResult> {
  const now = deps.now ?? new Date();
  const gmail = deps.gmail ?? createGmailReadClient();
  const limit = deps.maxMessages ?? DEFAULT_MAX_MESSAGES;

  const result: MailboxSyncResult = {
    mailboxId: mailbox.id,
    fetched: 0,
    repliesStored: 0,
    bouncesHandled: 0,
    discarded: 0,
    duplicates: 0,
    resynced: false,
    skipped: null,
  };

  // Phase 5's grant was send-only. Reported rather than attempted: a 403 every
  // two minutes tells the operator nothing, and the settings screen already
  // knows how to say "reconnect to enable reply detection".
  if (!canSync(mailbox)) {
    result.skipped = "no_read_scope";
    return result;
  }

  const { accessToken } = await accessTokenFor(data, mailbox, { now });

  const plan = await collectCandidates(gmail, accessToken, mailbox, limit);
  result.resynced = plan.resynced;

  for (const ref of plan.refs) {
    const outcome = await processCandidate(data, {
      gmail,
      accessToken,
      mailbox,
      ref,
      deps,
      now,
    });

    switch (outcome) {
      case "reply":
        result.repliesStored += 1;
        result.fetched += 1;
        break;
      case "bounce":
        result.bouncesHandled += 1;
        result.fetched += 1;
        break;
      case "duplicate":
        result.duplicates += 1;
        result.fetched += 1;
        break;
      case "discarded":
        result.discarded += 1;
        result.fetched += 1;
        break;
      case "not_inbound":
      case "gone":
        break;
    }
  }

  // Last, and only now. See the module comment — a cursor written before the
  // replies would lose them for good on a crash.
  await data.mailboxes.update(
    mailbox.id,
    { historyId: plan.historyId, lastSyncedAt: now },
    "mailbox.synced",
  );

  return result;
}

/* -------------------------------------------------------------------------
 * Choosing what to fetch
 * ---------------------------------------------------------------------- */

interface CandidatePlan {
  refs: GmailMessageRef[];
  /** The cursor to store once these have been processed. */
  historyId: string;
  resynced: boolean;
}

/**
 * The delta since the stored cursor, or a bounded search when there is none.
 *
 * Three entry states, all of which have to work:
 *
 *  - **No cursor.** A newly connected — or newly *re*connected — mailbox. The
 *    cursor is taken from the profile and a two-day search covers the window
 *    between the last send and the reconnect, which is exactly the gap the
 *    Phase 7 scope upgrade creates.
 *  - **A live cursor.** The ordinary path: one or more history pages.
 *  - **An expired cursor.** §5's "full re-sync fallback if the history ID has
 *    expired" — Gmail keeps roughly a week of history, so a worker that was down
 *    longer than that gets a seven-day search instead of silence.
 */
async function collectCandidates(
  gmail: GmailReadClient,
  accessToken: string,
  mailbox: Mailbox,
  limit: number,
): Promise<CandidatePlan> {
  if (!mailbox.historyId) {
    const profile = await gmail.getProfile({ accessToken });
    const found = await search(gmail, accessToken, CATCH_UP_QUERY, limit);
    return { refs: found, historyId: profile.historyId, resynced: false };
  }

  try {
    const refs: GmailMessageRef[] = [];
    let cursor = mailbox.historyId;
    let pageToken: string | undefined;

    do {
      const page: {
        added: GmailMessageRef[];
        historyId: string;
        nextPageToken: string | null;
      } = await gmail.listHistory({
        accessToken,
        startHistoryId: mailbox.historyId,
        pageToken,
      });

      refs.push(...page.added);
      cursor = page.historyId;
      pageToken = page.nextPageToken ?? undefined;
    } while (pageToken && refs.length < limit);

    // A backlog larger than one pass. The cursor is deliberately **not**
    // advanced: storing it would consume a delta whose tail was never
    // processed, and those replies would be gone for good. Leaving it where it
    // was means the next tick re-reads the same range and works further into
    // it, which is free — `replies.providerMessageId` is unique, so everything
    // already stored collides and is absorbed.
    if (refs.length > limit) {
      return {
        refs: refs.slice(0, limit),
        historyId: mailbox.historyId,
        resynced: false,
      };
    }

    return { refs, historyId: cursor, resynced: false };
  } catch (cause) {
    if (!(cause instanceof GmailError) || cause.kind !== "history_expired") throw cause;

    const profile = await gmail.getProfile({ accessToken });
    const found = await search(gmail, accessToken, RESYNC_QUERY, limit);
    return { refs: found, historyId: profile.historyId, resynced: true };
  }
}

async function search(
  gmail: GmailReadClient,
  accessToken: string,
  query: string,
  limit: number,
): Promise<GmailMessageRef[]> {
  const { messages } = await gmail.listMessages({
    accessToken,
    query,
    maxResults: limit,
  });
  return messages;
}

/* -------------------------------------------------------------------------
 * Processing one message
 * ---------------------------------------------------------------------- */

type CandidateOutcome =
  "reply" | "bounce" | "duplicate" | "discarded" | "not_inbound" | "gone";

async function processCandidate(
  data: ScopedDb,
  input: {
    gmail: GmailReadClient;
    accessToken: string;
    mailbox: Mailbox;
    ref: GmailMessageRef;
    deps: SyncDeps;
    now: Date;
  },
): Promise<CandidateOutcome> {
  // Cheap rejection before the fetch, when the history page told us the labels.
  if (input.ref.labelIds.some((label) => OUTBOUND_LABELS.has(label))) {
    return "not_inbound";
  }

  let fetched;
  try {
    fetched = await input.gmail.getMessage({
      accessToken: input.accessToken,
      id: input.ref.id,
    });
  } catch (cause) {
    // Deleted between the history page and the fetch. Routine, and skipping one
    // message must not abandon the rest of the page.
    if (cause instanceof GmailError && cause.kind === "not_found") return "gone";
    throw cause;
  }

  if (fetched.labelIds.some((label) => OUTBOUND_LABELS.has(label))) return "not_inbound";

  const message = parseInboundMessage(fetched);

  // Our own address in `From` means Gmail handed back a copy of something we
  // sent. A bounce is from the daemon, not from us, so this cannot swallow one.
  if (message.fromEmail && message.fromEmail === input.mailbox.email.toLowerCase()) {
    return "not_inbound";
  }

  const bounce = detectBounce(message);
  const match = await matchInbound(data, message, bounce);

  // The privacy boundary. See the module comment.
  if (!match) return "discarded";

  return bounce
    ? await recordBounce(data, { message, bounce, match, now: input.now })
    : await recordReply(data, { message, match, deps: input.deps, now: input.now });
}

/* -------------------------------------------------------------------------
 * Replies
 * ---------------------------------------------------------------------- */

async function recordReply(
  data: ScopedDb,
  input: { message: InboundMessage; match: Match; deps: SyncDeps; now: Date },
): Promise<CandidateOutcome> {
  const { message, match } = input;

  // §5: "Auto-replies and out-of-office do not count as replies in analytics
  // and do not stop the sequence — they reschedule it." Decided here, from RFC
  // 3834 headers, before any model is involved: the headers are definitive, the
  // answer is free, and an operator sending two hundred emails a week collects
  // a great many vacation responders that nobody should be paying to classify.
  const auto = detectAutoReply(message.headers);

  let reply: TenantRow<"replies">;
  try {
    reply = await data.replies.insert(
      {
        providerMessageId: message.providerMessageId,
        leadId: match.leadId,
        threadId: match.threadId,
        messageId: match.messageId,
        fromEmail: message.fromEmail ?? "unknown@unknown.invalid",
        snippet: message.snippet || message.bodyText.slice(0, 280),
        bodyText: message.bodyText,
        receivedAt: message.receivedAt,
      },
      "reply.received",
    );
  } catch (cause) {
    // §0 rule 7: the unique index is the mechanism, so a conflict is the answer
    // ("already stored"), not a failure.
    if (!isUniqueViolation(cause)) throw cause;
    return "duplicate";
  }

  await data.activities.insert(
    {
      leadId: match.leadId,
      // The prospect acted, but `activity_actor` names the three actors inside
      // this system and a recipient is not one of them — the same reasoning
      // `recordUnsubscribe` documents.
      actor: "system",
      type: "reply_received",
      summary: `Reply from ${message.fromEmail ?? "an unknown address"}${
        message.subject ? ` — ${message.subject}` : ""
      }`,
      metadata: {
        replyId: reply.id,
        threadId: match.threadId,
        matchStrategy: match.strategy,
        ...(match.messageId ? { messageId: match.messageId } : {}),
        providerMessageId: message.providerMessageId,
      },
    },
    "reply.received",
  );

  if (auto.automatic && auto.kind) {
    // Certain, so it carries confidence 1 and never reaches the model. The
    // consequence — reschedule, do not stop — is `apply.ts`'s, shared with the
    // model path and with the operator's correction.
    await applyIntent(data, {
      reply,
      intent: auto.kind,
      confidence: 1,
      reasoning: auto.evidence,
      source: "headers",
      now: input.now,
    });
    return "reply";
  }

  // The sequence is *not* stopped here. §5 puts that decision in
  // `reply.classify`, because what a human meant is exactly the judgement a
  // classifier exists to make.
  await input.deps.onReplyStored?.({
    workspaceId: data.workspaceId,
    replyId: reply.id,
    leadId: match.leadId,
  });

  return "reply";
}

/* -------------------------------------------------------------------------
 * Bounces
 * ---------------------------------------------------------------------- */

/**
 * Whether this DSN has already been handled.
 *
 * A bounce is not stored in `replies`, so it has no unique index to collide on.
 * The activity row carries the provider message id and serves as the guard —
 * which is also why the activity is written even when there is no outbound
 * message to attach the event to.
 */
async function bounceAlreadyRecorded(
  data: ScopedDb,
  providerMessageId: string,
): Promise<boolean> {
  const existing = await data.activities.findFirst({
    where: (t) =>
      sql`${t.type} = 'bounce_detected' and ${t.metadata} ->> 'providerMessageId' = ${providerMessageId}`,
  });
  return existing !== undefined;
}

async function recordBounce(
  data: ScopedDb,
  input: {
    message: InboundMessage;
    bounce: BounceReport;
    match: Match;
    now: Date;
  },
): Promise<CandidateOutcome> {
  const { message, match, now } = input;

  if (await bounceAlreadyRecorded(data, message.providerMessageId)) return "duplicate";

  // Attributed to the message that bounced where we can identify it — §4's
  // `emailEvents` hangs off a message, and Phase 9's step-level attribution
  // needs to know *which step* burned the address.
  if (match.messageId) {
    await data.emailEvents.insert(
      {
        messageId: match.messageId,
        type: "bounce",
        occurredAt: message.receivedAt,
        raw: {
          kind: input.bounce.kind,
          status: input.bounce.status,
          diagnostic: input.bounce.diagnostic,
          recipient: input.bounce.recipient,
          providerMessageId: message.providerMessageId,
        },
      },
      "email_event.bounce",
    );
  }

  // A soft bounce is a full mailbox, not a dead address — but three of them is
  // an address nobody reads. See `bounce.ts`.
  const escalated =
    input.bounce.kind === "soft" &&
    (await softBounceCount({
      workspaceId: data.workspaceId,
      leadId: match.leadId,
      since: new Date(now.getTime() - 90 * 24 * 60 * 60 * 1_000),
    })) >= SOFT_BOUNCE_LIMIT;

  const permanent = input.bounce.kind === "hard" || escalated;

  await data.activities.insert(
    {
      leadId: match.leadId,
      actor: "system",
      type: "bounce_detected",
      summary: escalated
        ? `${describeBounce(input.bounce)} This is the ${SOFT_BOUNCE_LIMIT}rd temporary failure, so the address is being suppressed anyway.`
        : describeBounce(input.bounce),
      metadata: {
        providerMessageId: message.providerMessageId,
        kind: input.bounce.kind,
        escalated,
        status: input.bounce.status,
        diagnostic: input.bounce.diagnostic,
        recipient: input.bounce.recipient,
        ...(match.messageId ? { messageId: match.messageId } : {}),
      },
    },
    "bounce.detected",
  );

  if (!permanent) return "bounce";

  const lead = await data.leads.findById(match.leadId);
  const address = input.bounce.recipient ?? lead?.email ?? null;

  // §3.2: "Hard bounce → immediate suppression + stop all enrolments." The
  // suppression is written first and outside the stop, for the reason
  // `unsubscribe.ts` documents at length: if the process dies between them, the
  // address is on the list and §3.2's send-time check refuses it regardless.
  if (address) await suppressAddress(data, address);

  // The Phase 6 seam, finally called. `stopOnBounce` also moves the lead to
  // `bounced` and cancels every pending step across every campaign.
  await stopOnBounce(data, match.leadId, {
    ...(match.messageId ? { messageId: match.messageId } : {}),
    now,
  });

  return "bounce";
}

/** @returns True when this call created the row; false when it already existed. */
async function suppressAddress(data: ScopedDb, email: string): Promise<boolean> {
  try {
    await data.suppressions.insert(
      {
        emailHash: hashEmail(email),
        domain: emailDomain(email),
        reason: "hard_bounce",
        notes: "The receiving server rejected delivery permanently.",
      },
      "suppression.hard_bounce",
    );
    return true;
  } catch (cause) {
    if (!isUniqueViolation(cause)) throw cause;
    return false;
  }
}
