import { sql } from "drizzle-orm";
import {
  index,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { citext, primaryId, timestamps } from "./_shared";
import { users, workspaceId } from "./identity";
import { messages } from "./messaging";
import { leads } from "./prospects";

/**
 * Meetings, tasks, activities — `PLAN.md` §4 "Meetings & work".
 */

export const meetingProvider = pgEnum("meeting_provider", ["cal_com", "google"]);

export const meetingStatus = pgEnum("meeting_status", [
  "scheduled",
  "rescheduled",
  "cancelled",
  "completed",
  "no_show",
]);

/** Who caused a timeline entry. §7's activity column shows this as a glyph. */
export const activityActor = pgEnum("activity_actor", ["system", "user", "ai"]);

export const meetings = pgTable(
  "meetings",
  {
    id: primaryId(),
    workspaceId: workspaceId(),
    leadId: uuid()
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    provider: meetingProvider().notNull(),
    /**
     * The booking id at the provider. Unique per provider per workspace.
     *
     * A reschedule mints a *new* uid at Cal.com and names the old one as
     * `rescheduleUid`. This column follows the chain to the newest uid rather
     * than opening a second row, so one booking that moved twice is still one
     * meeting — see `src/server/meetings/apply.ts`.
     */
    externalId: text().notNull(),
    /** The event type's title, e.g. "30 min intro". Shown on `/meetings`. */
    title: text(),
    startAt: timestamp({ withTimezone: true }).notNull(),
    endAt: timestamp({ withTimezone: true }).notNull(),
    attendeeEmail: citext(),
    status: meetingStatus().notNull().default("scheduled"),
    googleEventId: text(),
    /**
     * When the Google event was last written *by us*.
     *
     * Two-way sync loops without this: our push updates the event, Google's
     * next incremental list reports it as changed, and a handler that cannot
     * tell its own write from the operator's pushes again. `calendar.sync`
     * ignores any remote change not newer than this.
     */
    googleSyncedAt: timestamp({ withTimezone: true }),
    bookingUrl: text(),
    /**
     * The pre-meeting brief — §8 Phase 8: "Pre-meeting brief generated from the
     * lead's timeline."
     *
     * Stored rather than generated on view: it is an LLM call with a cost
     * logged to `aiGenerations`, and re-running it every time the page renders
     * would bill the operator for scrolling.
     */
    brief: text(),
    briefGeneratedAt: timestamp({ withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("meetings_workspace_idx").on(t.workspaceId),
    // §8 Phase 8: "A replayed webhook creates exactly one meeting." This
    // constraint is what makes that true, rather than a check in the handler.
    uniqueIndex("meetings_workspace_provider_external_key").on(
      t.workspaceId,
      t.provider,
      t.externalId,
    ),
    index("meetings_lead_idx").on(t.leadId),
    index("meetings_workspace_start_idx").on(t.workspaceId, t.startAt),
    // `calendar.sync` arrives holding a Google event id and nothing else.
    index("meetings_google_event_idx").on(t.workspaceId, t.googleEventId),
  ],
);

export const tasks = pgTable(
  "tasks",
  {
    id: primaryId(),
    workspaceId: workspaceId(),
    leadId: uuid().references(() => leads.id, { onDelete: "cascade" }),
    userId: uuid().references(() => users.id, { onDelete: "set null" }),
    /**
     * The message this task is about, where there is one. §8 Phase 6 puts
     * manual-assist (LinkedIn/WhatsApp) on this table, and that page must show
     * *this step's* rendered body with a copy button — with only `leadId` it
     * would have to guess which of the lead's messages it meant.
     */
    messageId: uuid().references(() => messages.id, { onDelete: "cascade" }),
    /**
     * The meeting this task is about, where there is one — Phase 8's reminder,
     * outcome and cancellation tasks.
     *
     * Separate from `messageId` rather than a polymorphic `(entity, entityId)`
     * pair, because the unique index below has to be a real constraint and a
     * polymorphic key cannot carry a foreign key or cascade a delete.
     */
    meetingId: uuid().references(() => meetings.id, { onDelete: "cascade" }),
    /** e.g. `review_draft`, `send_linkedin`, `send_whatsapp`, `add_context`. */
    type: text().notNull(),
    title: text().notNull(),
    dueAt: timestamp({ withTimezone: true }),
    completedAt: timestamp({ withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("tasks_workspace_idx").on(t.workspaceId),
    index("tasks_lead_idx").on(t.leadId),
    index("tasks_message_idx").on(t.messageId),
    index("tasks_meeting_idx").on(t.meetingId),
    // §0 rule 7: `message.render` runs twice and must not mint a second task.
    // Idempotent by constraint, not by check-then-write.
    uniqueIndex("tasks_message_type_key")
      .on(t.messageId, t.type)
      .where(sql`message_id is not null`),
    // The same guarantee for meetings, and it is load-bearing in a way the
    // message one is not: `meeting.tick` runs every fifteen minutes over the
    // *same* meeting for a day before the call. Without this it would mint a
    // reminder task on every pass.
    uniqueIndex("tasks_meeting_type_key")
      .on(t.meetingId, t.type)
      .where(sql`meeting_id is not null`),
    // The operator's queue: open tasks, soonest first.
    index("tasks_open_idx")
      .on(t.workspaceId, t.dueAt)
      .where(sql`completed_at is null`),
  ],
);

/**
 * The merged activity timeline — §4: "**every state change in the system
 * writes here**", and §7's signature UI element.
 *
 * Distinct from `auditLog`: this is the operator-facing story of a lead,
 * written in plain language. `auditLog` is the compliance record of who
 * changed which column. They serve different readers and are not merged.
 */
export const activities = pgTable(
  "activities",
  {
    id: primaryId(),
    workspaceId: workspaceId(),
    leadId: uuid()
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    actor: activityActor().notNull().default("system"),
    /** e.g. `message_sent`, `reply_received`, `stage_changed`, `enrolled`. */
    type: text().notNull(),
    summary: text().notNull(),
    metadata: jsonb(),
    createdAt: timestamps.createdAt,
  },
  (t) => [
    index("activities_workspace_idx").on(t.workspaceId),
    // The lead detail view reads exactly this: one lead, newest first.
    index("activities_lead_created_idx").on(t.leadId, t.createdAt),
  ],
);
