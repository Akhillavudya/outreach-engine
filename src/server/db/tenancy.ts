import type { InferInsertModel, InferSelectModel } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";

import {
  activities,
  aiGenerations,
  aiPrompts,
  auditLog,
  campaigns,
  companies,
  dailySendCounters,
  emailEvents,
  enrollments,
  imports,
  instagramProspects,
  instagramScrapeBatches,
  instagramScrapeRuns,
  leadTags,
  leads,
  mailboxes,
  meetings,
  messages,
  replies,
  savedViews,
  sequenceSteps,
  suppressions,
  tags,
  tasks,
  threads,
  users,
} from "./schema";

/**
 * The tenant table registry.
 *
 * `PLAN.md` §0 rule 9: "There is no query in this codebase that reads or
 * writes tenant data without a `workspaceId` filter enforced by the data
 * layer, not by the caller remembering to add it."
 *
 * This object is that enforcement's foundation. A table listed here is
 * reachable only through `scopedDb`, which supplies the filter. Adding a
 * tenant table and forgetting to register it does not create a hole — it
 * creates a table with no data-access path at all, which is noticed
 * immediately.
 *
 * Deliberately absent:
 * - `workspaces` — it *is* the tenant, so it cannot be scoped by itself.
 * - `accounts`, `sessions`, `verificationTokens` — owned by Auth.js, addressed
 *   by token before a workspace is known.
 * - `webhookEvents` — §4 makes it global on purpose: the replay guard has to
 *   work at the moment of receipt, before the payload has been resolved to a
 *   workspace.
 */
export const tenantTables = {
  activities,
  aiGenerations,
  aiPrompts,
  auditLog,
  campaigns,
  companies,
  dailySendCounters,
  emailEvents,
  enrollments,
  imports,
  instagramProspects,
  instagramScrapeBatches,
  instagramScrapeRuns,
  leadTags,
  leads,
  mailboxes,
  meetings,
  messages,
  replies,
  savedViews,
  sequenceSteps,
  suppressions,
  tags,
  tasks,
  threads,
  users,
} as const;

/**
 * Shape every tenant table must have: a single-column `id` to address a row by,
 * and the `workspaceId` the scope filters on.
 *
 * The `satisfies` below is the compile-time check. A table missing either
 * column fails to build.
 */
export interface TenantColumns {
  id: PgColumn;
  workspaceId: PgColumn;
}

const _registryShapeCheck = tenantTables satisfies Record<
  string,
  PgTable & TenantColumns
>;
void _registryShapeCheck;

export type TenantTableMap = typeof tenantTables;
export type TenantTableName = keyof TenantTableMap;

/**
 * Drops keys from a type that TypeScript has not resolved yet.
 *
 * The obvious `Omit<T, K>` cannot be used here. `Omit` expands to
 * `Pick<T, Exclude<keyof T, K>>`, and when `T` is generic-dependent — as
 * `InferInsertModel<TenantTableMap[K]>` is — the whole thing defers and the
 * deferred result silently loses every *optional* property. What survives is
 * only the columns that are NOT NULL without a default, so an insert would
 * fail to compile the moment it set a nullable column.
 *
 * `T extends infer R` forces resolution first; the key-remapping map then runs
 * over a concrete type and preserves optionality.
 */
type OmitResolved<T, Keys extends PropertyKey> = T extends infer R
  ? { [P in keyof R as P extends Keys ? never : P]: R[P] }
  : never;

/** Row, insert and update shapes, one entry per table. */
type TenantRowMap = { [K in TenantTableName]: InferSelectModel<TenantTableMap[K]> };

type TenantInsertMap = {
  [K in TenantTableName]: OmitResolved<
    InferInsertModel<TenantTableMap[K]>,
    "workspaceId"
  >;
};

type TenantUpdateMap = {
  [K in TenantTableName]: Partial<OmitResolved<TenantInsertMap[K], "id">>;
};

/** A row as read back from a tenant table. */
export type TenantRow<K extends TenantTableName> = TenantRowMap[K];

/**
 * The values accepted when inserting.
 *
 * `workspaceId` is omitted, and that omission is the point: the scope supplies
 * it, so a caller cannot write a row into a workspace other than their own —
 * not because they are trusted to pass the right value, but because there is
 * no parameter to pass a wrong one through.
 */
export type TenantInsert<K extends TenantTableName> = TenantInsertMap[K];

/** Columns the caller may change. `id` and `workspaceId` are not among them. */
export type TenantUpdate<K extends TenantTableName> = TenantUpdateMap[K];

/**
 * Tables that may be read through the scope but never written through it.
 *
 * `auditLog` is append-only and written by the audit writer itself — routing
 * it through the generic mutation path would recurse, and an audit trail
 * whose own rows can be edited or deleted is not evidence of anything.
 */
export const readOnlyTenantTables = ["auditLog"] as const;

export type ReadOnlyTenantTableName = (typeof readOnlyTenantTables)[number];

/**
 * Columns never copied into an audit record.
 *
 * §5 stores OAuth tokens encrypted; writing them into `auditLog.before` would
 * quietly create a second, unencrypted copy of the thing the encryption
 * exists to protect.
 */
export const redactedAuditColumns = new Set<string>([
  "encryptedAccessToken",
  "encryptedRefreshToken",
]);
