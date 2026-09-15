import { sql } from "drizzle-orm";
import {
  index,
  integer,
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

/**
 * When each materialised view was last rebuilt — §8 Phase 9's `metrics.rollup`.
 *
 * **Why a table.** Postgres records no refresh timestamp for a materialised
 * view. `pg_class` says whether it holds data, never how old that data is. The
 * analytics page has to print "as of 03:00" above numbers that are a rollup
 * behind (see `DECISIONS.md` D44), and a page that cannot say how stale it is
 * would be a page the operator has to trust blindly.
 *
 * **Not workspace-scoped, and it cannot be.** A materialised view is one object
 * covering every tenant; there is no per-workspace refresh to record. It holds
 * no tenant data — a view name, a timestamp, a duration and a row count — so
 * there is nothing here for §0 rule 9 to guard, which is the same reasoning
 * that keeps `webhookEvents` out of the tenant registry.
 *
 * `durationMs` and `rowCount` are kept because Phase 9's Definition of Done is
 * a time budget ("rollup completes in under 30 seconds on 100k messages"). A
 * budget nobody measures in production is a budget that quietly stops holding.
 */
export const metricsRollups = pgTable(
  "metrics_rollups",
  {
    id: primaryId(),
    /** The view this row describes, e.g. `mv_message_facts`. */
    viewName: text().notNull(),
    /** When the refresh finished. The "as of" the analytics page prints. */
    refreshedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    /** How long the refresh took, for the Phase 9 budget above. */
    durationMs: integer().notNull().default(0),
    /** Rows in the view afterwards. A sudden collapse is worth noticing. */
    rowCount: integer().notNull().default(0),
    ...timestamps,
  },
  // One row per view, updated in place. A history would need pruning, and the
  // only question anyone asks of this table is "how old is what I am reading".
  (t) => [uniqueIndex("metrics_rollups_view_key").on(t.viewName)],
);

/**
 * Proof that a worker process is alive — the missing half of `/api/health`.
 *
 * **Why this table exists.** `fly.toml` gives the worker no HTTP listener, by
 * design: it polls Postgres and calls Google, and a public port on a process
 * holding decrypted OAuth tokens buys nothing. The consequence is that nothing
 * health-checks it. `/api/health` reported `queue: up` — which only ever meant
 * "the *app* can reach pg-boss" — and read as reassurance while the worker had
 * in fact been dead for a month and every enrolment was sitting unclaimed.
 *
 * A heartbeat is the one signal that survives having no listener. The worker
 * already holds the database connection it needs, the app already reads that
 * database, and a row with a timestamp on it cannot claim to be alive while the
 * process that writes it is not running.
 *
 * **Not workspace-scoped, and it cannot be.** A worker serves every tenant.
 * Same reasoning as `metricsRollups` above: no tenant data, nothing for §0
 * rule 9 to guard.
 */
export const workerHeartbeats = pgTable(
  "worker_heartbeats",
  {
    id: primaryId(),
    /**
     * Which process this row belongs to — `FLY_MACHINE_ID` in production, a
     * per-process uuid anywhere else.
     *
     * Keyed by instance rather than a single fixed row so a redeploy overlap,
     * or an accidental second worker, is *visible* as two rows instead of two
     * processes fighting over one.
     */
    instanceId: text().notNull(),
    /** `FLY_REGION`, or null off Fly. Context for a heartbeat that stopped. */
    region: text(),
    /** Package version the process is running. */
    version: text(),
    /** When this process started. A rising value means it is restart-looping. */
    startedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    /** Last beat. Everything the probe decides, it decides from this column. */
    beatAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("worker_heartbeats_instance_key").on(t.instanceId),
    index("worker_heartbeats_beat_idx").on(t.beatAt),
  ],
);
