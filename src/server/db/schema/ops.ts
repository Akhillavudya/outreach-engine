import { sql } from "drizzle-orm";
import {
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { primaryId, timestamps } from "./_shared";
import { users, workspaceId } from "./identity";

/**
 * Operational tables — `PLAN.md` §4 "AI & operations".
 */

/**
 * Idempotency guard for every inbound webhook — §0 rule 7, §5 `webhook.calcom`.
 *
 * Deliberately *not* workspace-scoped: a webhook arrives before its workspace
 * is known, and the guard has to be effective at the moment of receipt. The
 * handler resolves the workspace from the payload after this row is claimed.
 */
export const webhookEvents = pgTable(
  "webhook_events",
  {
    id: primaryId(),
    provider: text().notNull(),
    /** The provider's own event id. The unique index is the replay guard. */
    externalId: text().notNull(),
    payload: jsonb().notNull(),
    processedAt: timestamp({ withTimezone: true }),
    error: text(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("webhook_events_provider_external_key").on(t.provider, t.externalId),
    index("webhook_events_unprocessed_idx")
      .on(t.createdAt)
      .where(sql`processed_at is null`),
  ],
);

/**
 * The compliance record — §8 Phase 1: "`auditLog` writes on every mutation."
 *
 * `before` and `after` hold the changed columns only, not whole rows: a full
 * snapshot of every write would duplicate the lead database inside the audit
 * table and make it a second place personal data has to be purged from.
 *
 * There is no `updatedAt`: an audit row that can be edited is not an audit row.
 * Nothing in the codebase updates or deletes from this table.
 */
export const auditLog = pgTable(
  "audit_log",
  {
    id: primaryId(),
    workspaceId: workspaceId(),
    /** Null for system actions taken by the worker with no operator present. */
    userId: uuid().references(() => users.id, { onDelete: "set null" }),
    /** Verb, e.g. `lead.update`, `campaign.delete`, `mailbox.connect`. */
    action: text().notNull(),
    /** Table name the action targeted, e.g. `leads`. */
    entity: text().notNull(),
    entityId: uuid(),
    before: jsonb(),
    after: jsonb(),
    ip: text(),
    createdAt: timestamps.createdAt,
  },
  (t) => [
    index("audit_log_workspace_created_idx").on(t.workspaceId, t.createdAt),
    index("audit_log_entity_idx").on(t.workspaceId, t.entity, t.entityId),
    index("audit_log_user_idx").on(t.userId),
  ],
);
