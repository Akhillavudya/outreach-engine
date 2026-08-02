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
    /** The booking id at the provider. Unique per provider per workspace. */
    externalId: text().notNull(),
    startAt: timestamp({ withTimezone: true }).notNull(),
    endAt: timestamp({ withTimezone: true }).notNull(),
    attendeeEmail: citext(),
    status: meetingStatus().notNull().default("scheduled"),
    googleEventId: text(),
    bookingUrl: text(),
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
  ],
);

export const tasks = pgTable(
  "tasks",
  {
    id: primaryId(),
    workspaceId: workspaceId(),
    leadId: uuid().references(() => leads.id, { onDelete: "cascade" }),
    userId: uuid().references(() => users.id, { onDelete: "set null" }),
    /** e.g. `review_draft`, `follow_up_reply`, `pre_meeting_brief`. */
    type: text().notNull(),
    title: text().notNull(),
    dueAt: timestamp({ withTimezone: true }),
    completedAt: timestamp({ withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("tasks_workspace_idx").on(t.workspaceId),
    index("tasks_lead_idx").on(t.leadId),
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
