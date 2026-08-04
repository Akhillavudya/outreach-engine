import { sql } from "drizzle-orm";
import {
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { citext, primaryId, timestamps } from "./_shared";
import { aiGenerations } from "./ai";
import { enrollments, sequenceChannel, sequenceSteps } from "./campaigns";
import { mailboxes, users, workspaceId } from "./identity";
import { leads } from "./prospects";

/**
 * Messages, events, replies, counters, suppressions — `PLAN.md` §4
 * "Campaigns & sending", §3.2, §3.3.
 */

export const messageDirection = pgEnum("message_direction", ["outbound", "inbound"]);

export const messageStatus = pgEnum("message_status", [
  "draft",
  "queued",
  "scheduled",
  "sent",
  "failed",
  "skipped",
]);

/**
 * Why a send did not happen. §5 `message.send`: "Any check failing writes
 * status `skipped` with a `skipReason`, never a silent drop."
 */
export const skipReason = pgEnum("skip_reason", [
  "kill_switch",
  "do_not_contact",
  "suppressed",
  "daily_cap",
  "warmup_cap",
  "outside_window",
  "no_email",
  "low_confidence",
  "mailbox_unhealthy",
  /**
   * §3.3 stop-on-reply cancels *pending* message rows, not just enrolments.
   * Reusing `do_not_contact` would be a lie and a null `skipReason` is
   * indistinguishable from a bug. Phase 9's step-level attribution depends on
   * telling "cancelled because we won" apart from "cancelled because the
   * mailbox was down".
   */
  "replied",
  /** Written by `stopOnBounce` — its caller arrives in Phase 7. */
  "bounced",
  /** The operator pressed "Skip this step" in `/drafts`. */
  "operator_skipped",
]);

export const emailEventType = pgEnum("email_event_type", [
  "delivered",
  "open",
  "click",
  "bounce",
  "complaint",
  "unsubscribe",
]);

export const replyIntent = pgEnum("reply_intent", [
  "positive",
  "interested_later",
  "neutral",
  "objection",
  "not_interested",
  "out_of_office",
  "unsubscribe_request",
  "wrong_person",
  "auto_reply",
]);

/** §3.2: the five reasons an address lands on the suppression list. */
export const suppressionReason = pgEnum("suppression_reason", [
  "unsubscribed",
  "hard_bounce",
  "complaint",
  "manual",
  "competitor",
]);

export const threads = pgTable(
  "threads",
  {
    id: primaryId(),
    workspaceId: workspaceId(),
    providerThreadId: text().notNull(),
    leadId: uuid().references(() => leads.id, { onDelete: "cascade" }),
    subject: text(),
    lastMessageAt: timestamp({ withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("threads_workspace_idx").on(t.workspaceId),
    uniqueIndex("threads_workspace_provider_key").on(t.workspaceId, t.providerThreadId),
    index("threads_lead_idx").on(t.leadId),
  ],
);

export const messages = pgTable(
  "messages",
  {
    id: primaryId(),
    workspaceId: workspaceId(),
    leadId: uuid()
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    enrollmentId: uuid().references(() => enrollments.id, { onDelete: "set null" }),
    stepId: uuid().references(() => sequenceSteps.id, { onDelete: "set null" }),
    channel: sequenceChannel().notNull().default("email"),
    direction: messageDirection().notNull().default("outbound"),
    status: messageStatus().notNull().default("draft"),
    skipReason: skipReason(),
    subject: text(),
    bodyHtml: text(),
    bodyText: text(),
    providerMessageId: text(),
    providerThreadId: text(),
    scheduledAt: timestamp({ withTimezone: true }),
    sentAt: timestamp({ withTimezone: true }),
    error: text(),
    aiGenerationId: uuid().references(() => aiGenerations.id, { onDelete: "set null" }),
    approvedBy: uuid().references(() => users.id, { onDelete: "set null" }),
    approvedAt: timestamp({ withTimezone: true }),
    /**
     * §0 rule 7. `enrollment.tick` builds this as `${enrollmentId}:${stepIndex}`,
     * so a job that runs twice collides on the unique index instead of sending
     * the same email twice. The constraint is the idempotency mechanism —
     * not a check-then-write in the handler.
     */
    idempotencyKey: text(),
    ...timestamps,
  },
  (t) => [
    index("messages_workspace_idx").on(t.workspaceId),
    uniqueIndex("messages_idempotency_key")
      .on(t.idempotencyKey)
      .where(sql`${t.idempotencyKey} is not null`),
    index("messages_lead_idx").on(t.leadId),
    index("messages_enrollment_idx").on(t.enrollmentId),
    index("messages_workspace_status_idx").on(t.workspaceId, t.status),
    index("messages_provider_thread_idx").on(t.workspaceId, t.providerThreadId),
  ],
);

export const emailEvents = pgTable(
  "email_events",
  {
    id: primaryId(),
    workspaceId: workspaceId(),
    messageId: uuid()
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    type: emailEventType().notNull(),
    occurredAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    ip: text(),
    userAgent: text(),
    url: text(),
    raw: jsonb(),
    createdAt: timestamps.createdAt,
  },
  (t) => [
    index("email_events_workspace_idx").on(t.workspaceId),
    index("email_events_message_idx").on(t.messageId),
    /**
     * §4: "dedupe opens by `(messageId, type, date_trunc('minute', occurredAt))`".
     *
     * Restricted to opens on purpose — two clicks on different links inside the
     * same minute are two real events and must not collapse. `at time zone
     * 'UTC'` is required for the expression to be IMMUTABLE and therefore
     * indexable.
     */
    uniqueIndex("email_events_open_dedupe_key")
      .on(
        t.messageId,
        t.type,
        sql`date_trunc('minute', ${t.occurredAt} at time zone 'UTC')`,
      )
      .where(sql`${t.type} = 'open'`),
  ],
);

export const replies = pgTable(
  "replies",
  {
    id: primaryId(),
    workspaceId: workspaceId(),
    messageId: uuid().references(() => messages.id, { onDelete: "set null" }),
    leadId: uuid()
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    threadId: uuid().references(() => threads.id, { onDelete: "set null" }),
    /**
     * Gmail's id for the inbound message — `mailbox.sync`'s idempotency key
     * (§0 rule 7), the same role `messages.idempotencyKey` plays for sends.
     *
     * The unique index below is the mechanism: a history page replayed after a
     * crash collides instead of storing the prospect's reply a second time.
     * Nullable so a reply recorded by any future non-Gmail path is still
     * representable.
     */
    providerMessageId: text(),
    fromEmail: citext().notNull(),
    snippet: text(),
    bodyText: text(),
    receivedAt: timestamp({ withTimezone: true }).notNull(),
    intent: replyIntent(),
    /** 0.000–1.000 from the classifier. Numeric so it compares exactly. */
    confidence: numeric({ precision: 4, scale: 3 }),
    classifiedAt: timestamp({ withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("replies_workspace_idx").on(t.workspaceId),
    index("replies_lead_idx").on(t.leadId),
    index("replies_thread_idx").on(t.threadId),
    index("replies_workspace_intent_idx").on(t.workspaceId, t.intent),
    uniqueIndex("replies_workspace_provider_message_key")
      .on(t.workspaceId, t.providerMessageId)
      .where(sql`${t.providerMessageId} is not null`),
    /** `/inbox` reads newest-first within an intent group. */
    index("replies_workspace_received_idx").on(t.workspaceId, t.receivedAt),
  ],
);

/**
 * §3.3: "Per-mailbox daily cap enforced by an atomic counter row
 * (`SELECT ... FOR UPDATE` on `daily_send_counters`), not by counting messages."
 *
 * The unique index is what makes the upsert safe under concurrency; Phase 5's
 * send job locks the row for the duration of the send.
 */
export const dailySendCounters = pgTable(
  "daily_send_counters",
  {
    id: primaryId(),
    workspaceId: workspaceId(),
    mailboxId: uuid()
      .notNull()
      .references(() => mailboxes.id, { onDelete: "cascade" }),
    /** Calendar date in the mailbox's timezone, not UTC. */
    date: date({ mode: "string" }).notNull(),
    sentCount: integer().notNull().default(0),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("daily_send_counters_mailbox_date_key").on(t.mailboxId, t.date),
    index("daily_send_counters_workspace_idx").on(t.workspaceId),
  ],
);

/**
 * §3.2 suppression list.
 *
 * The address is stored as a sha256 hash, never in plaintext: a deleted lead
 * must be genuinely purged while the address stays permanently un-importable.
 * `domain` is kept in the clear because domain-level suppression is a
 * legitimate operator action and the domain is not personal data.
 */
export const suppressions = pgTable(
  "suppressions",
  {
    id: primaryId(),
    workspaceId: workspaceId(),
    emailHash: text().notNull(),
    domain: citext(),
    reason: suppressionReason().notNull(),
    notes: text(),
    ...timestamps,
  },
  (t) => [
    index("suppressions_workspace_idx").on(t.workspaceId),
    uniqueIndex("suppressions_workspace_hash_key").on(t.workspaceId, t.emailHash),
    index("suppressions_workspace_domain_idx").on(t.workspaceId, t.domain),
  ],
);
