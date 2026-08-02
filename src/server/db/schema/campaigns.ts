import {
  boolean,
  index,
  integer,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { primaryId, timestamps } from "./_shared";
import { aiPrompts } from "./ai";
import { mailboxes, workspaceId } from "./identity";
import { leads } from "./prospects";

/**
 * Campaigns, sequences, enrolments — `PLAN.md` §4 "Campaigns & sending".
 */

export const campaignStatus = pgEnum("campaign_status", [
  "draft",
  "active",
  "paused",
  "archived",
]);

/** §3.1: LinkedIn and WhatsApp are manual-assist only — the system never sends them. */
export const sequenceChannel = pgEnum("sequence_channel", [
  "email",
  "linkedin_manual",
  "whatsapp_manual",
]);

export const enrollmentStatus = pgEnum("enrollment_status", [
  "active",
  "paused",
  "completed",
  "stopped_replied",
  "stopped_bounced",
  "stopped_unsubscribed",
  "stopped_manual",
]);

export const campaigns = pgTable(
  "campaigns",
  {
    id: primaryId(),
    workspaceId: workspaceId(),
    name: text().notNull(),
    status: campaignStatus().notNull().default("draft"),
    mailboxId: uuid().references(() => mailboxes.id, { onDelete: "set null" }),
    dailyCap: integer(),
    /** ISO weekdays, 1 = Monday. Null inherits the mailbox's schedule. */
    sendingDays: smallint().array(),
    /** Minutes from midnight, evaluated in the lead's timezone where known. */
    windowStart: smallint(),
    windowEnd: smallint(),
    /** §3.3: on by default, and it stops the lead across *all* campaigns. */
    stopOnReply: boolean().notNull().default(true),
    requireApproval: boolean().notNull().default(true),
    /** §3.2: opt-in per campaign, defaults off. Open rate is labelled unreliable. */
    trackOpens: boolean().notNull().default(false),
    ...timestamps,
  },
  (t) => [
    index("campaigns_workspace_idx").on(t.workspaceId),
    index("campaigns_workspace_status_idx").on(t.workspaceId, t.status),
  ],
);

export const sequenceSteps = pgTable(
  "sequence_steps",
  {
    id: primaryId(),
    workspaceId: workspaceId(),
    campaignId: uuid()
      .notNull()
      .references(() => campaigns.id, { onDelete: "cascade" }),
    stepIndex: smallint().notNull(),
    channel: sequenceChannel().notNull().default("email"),
    delayDays: smallint().notNull().default(0),
    delayHours: smallint().notNull().default(0),
    subjectTemplate: text(),
    bodyTemplate: text(),
    useAi: boolean().notNull().default(false),
    /** Which prompt renders this step. Required in practice when `useAi`. */
    aiPromptId: uuid().references(() => aiPrompts.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [
    index("sequence_steps_workspace_idx").on(t.workspaceId),
    uniqueIndex("sequence_steps_campaign_index_key").on(t.campaignId, t.stepIndex),
  ],
);

export const enrollments = pgTable(
  "enrollments",
  {
    id: primaryId(),
    workspaceId: workspaceId(),
    campaignId: uuid()
      .notNull()
      .references(() => campaigns.id, { onDelete: "cascade" }),
    leadId: uuid()
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    status: enrollmentStatus().notNull().default("active"),
    currentStep: smallint().notNull().default(0),
    nextRunAt: timestamp({ withTimezone: true }),
    enrolledAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp({ withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("enrollments_workspace_idx").on(t.workspaceId),
    // §4: a lead is in a campaign at most once. This is also what makes
    // enrolment idempotent under §0 rule 7.
    uniqueIndex("enrollments_campaign_lead_key").on(t.campaignId, t.leadId),
    // The `enrollment.tick` job's only query: due work, ordered.
    index("enrollments_due_idx").on(t.status, t.nextRunAt),
    index("enrollments_lead_idx").on(t.leadId),
  ],
);
