import "server-only";

import { and, eq, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";

import { db, type Database } from "./index";
import { auditLog } from "./schema";
import {
  readOnlyTenantTables,
  redactedAuditColumns,
  tenantTables,
  type ReadOnlyTenantTableName,
  type TenantColumns,
  type TenantInsert,
  type TenantRow,
  type TenantTableMap,
  type TenantTableName,
  type TenantUpdate,
} from "./tenancy";

/**
 * The workspace-scoped data-access layer — `PLAN.md` §8 Phase 1: "a
 * `scopedDb(workspaceId)` data-access layer that makes it impossible to query
 * tenant tables without a workspace filter — enforce it in types, not
 * conventions."
 *
 * How the guarantee is constructed:
 *
 * 1. Every tenant table is reachable only through this module. The unscoped
 *    `db` handle lives in `./index`, and an ESLint rule forbids importing it
 *    from outside `src/server/db/`.
 * 2. Every statement issued here carries `workspace_id = $scope`. The filter is
 *    added by the query builder, not by the caller — `FindOptions.where` is
 *    ANDed with the scope and cannot replace it.
 * 3. `TenantInsert` omits `workspaceId`. A caller has no parameter through
 *    which to write a row into someone else's workspace.
 * 4. `update` and `delete` match on `id` AND scope, so an id belonging to
 *    another workspace matches zero rows rather than one.
 * 5. Every mutation writes `auditLog` in the same transaction as the change,
 *    so no write can succeed unaudited.
 *
 * Cross-workspace access is therefore not "prevented by review" — it has no
 * representation in this API.
 */

/**
 * Who is performing a mutation, for the audit record.
 *
 * `userId: null` means the worker acted with no operator present. That is a
 * real case, not a missing value.
 */
export interface Actor {
  userId: string | null;
  ip?: string | null;
}

/** Background jobs act as this. */
export const SYSTEM_ACTOR: Actor = { userId: null, ip: null };

/** `db`, or an open transaction. Every statement here runs on one of these. */
type Executor = Database | Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * A tenant table with its per-table typing erased.
 *
 * Drizzle types its query builders against a concrete table; selecting the
 * table at runtime from a generic key erases that. The erasure is confined to
 * the four `runQuery` helpers below — every public method is typed against the
 * concrete table through `ScopedRepository<K>`, so callers keep full
 * inference. Nothing in the erased region can bypass the scope: `scopeWhere`
 * is applied on the same erased handle, before the statement is built.
 */
type ErasedTable = TenantTableMap[TenantTableName] & TenantColumns;

export type WhereBuilder<K extends TenantTableName> = (
  table: TenantTableMap[K],
) => SQL | undefined;

/**
 * Something to sort by: a column, `asc(col)`/`desc(col)`, or a list of either.
 * Bare columns are accepted because ordering by one is the common case and
 * wrapping every such call in `asc()` is noise.
 */
export type OrderByTerm = SQL | PgColumn;

export interface FindOptions<K extends TenantTableName> {
  /** Extra conditions, ANDed with the workspace scope — never replacing it. */
  where?: WhereBuilder<K>;
  orderBy?: (table: TenantTableMap[K]) => OrderByTerm | OrderByTerm[];
  limit?: number;
  offset?: number;
}

export interface ScopedReader<K extends TenantTableName> {
  findMany(options?: FindOptions<K>): Promise<TenantRow<K>[]>;
  findFirst(options?: Omit<FindOptions<K>, "limit">): Promise<TenantRow<K> | undefined>;
  findById(id: string): Promise<TenantRow<K> | undefined>;
  count(where?: WhereBuilder<K>): Promise<number>;
}

export interface ScopedWriter<K extends TenantTableName> {
  /** @param action Audit verb. Defaults to `<table>.create`. */
  insert(values: TenantInsert<K>, action?: string): Promise<TenantRow<K>>;
  insertMany(values: TenantInsert<K>[], action?: string): Promise<TenantRow<K>[]>;
  /** @returns The updated row, or `undefined` if no row in this workspace matched. */
  update(
    id: string,
    values: TenantUpdate<K>,
    action?: string,
  ): Promise<TenantRow<K> | undefined>;
  /** @returns Whether a row in this workspace matched and was removed. */
  delete(id: string, action?: string): Promise<boolean>;
}

/**
 * Read-only tables expose no mutators — the methods are absent from the type,
 * not present and guarded at runtime.
 */
export type ScopedRepository<K extends TenantTableName> =
  K extends ReadOnlyTenantTableName ? ScopedReader<K> : ScopedReader<K> & ScopedWriter<K>;

export type ScopedDb = {
  readonly workspaceId: string;
  readonly actor: Actor;
  /** Runs `fn` in one transaction; the handle it receives is scoped identically. */
  transaction<T>(fn: (tx: ScopedDb) => Promise<T>): Promise<T>;
} & { [K in TenantTableName]: ScopedRepository<K> };

const workspaceIdSchema = z.uuid("workspaceId must be a uuid");
const readOnly: ReadonlySet<string> = new Set(readOnlyTenantTables);

/** Builds `workspace_id = $scope [AND extra]`. The scope is never optional. */
function scopeWhere(table: ErasedTable, workspaceId: string, extra?: SQL): SQL {
  const scope = eq(table.workspaceId, workspaceId);
  return extra ? (and(scope, extra) ?? scope) : scope;
}

/** Replaces values that must never be duplicated into the audit trail. */
function redactForAudit(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    out[key] = redactedAuditColumns.has(key) ? "[redacted]" : value;
  }
  return out;
}

/**
 * Narrows an audit before/after pair to the columns that actually changed.
 *
 * §4 records the delta rather than whole-row snapshots: a full copy of every
 * write would make `auditLog` a second store of personal data, which §3.2's
 * purge would then also have to clear.
 */
export function auditDelta(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): { before: Record<string, unknown>; after: Record<string, unknown> } {
  const beforeDelta: Record<string, unknown> = {};
  const afterDelta: Record<string, unknown> = {};
  for (const key of Object.keys(after)) {
    // Dates and jsonb must compare by value, not by reference.
    if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue;
    beforeDelta[key] = before[key];
    afterDelta[key] = after[key];
  }
  return { before: redactForAudit(beforeDelta), after: redactForAudit(afterDelta) };
}

interface AuditEntry {
  action: string;
  entity: string;
  entityId: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

async function writeAudit(
  executor: Executor,
  workspaceId: string,
  actor: Actor,
  entry: AuditEntry,
): Promise<void> {
  await executor.insert(auditLog).values({
    workspaceId,
    userId: actor.userId,
    action: entry.action,
    entity: entry.entity,
    entityId: entry.entityId,
    before: entry.before,
    after: entry.after,
    ip: actor.ip ?? null,
  });
}

/** A row as it comes back from the erased query core. */
type ErasedRow = Record<string, unknown>;

function buildRepository<K extends TenantTableName>(
  name: K,
  workspaceId: string,
  actor: Actor,
  executor: Executor,
  runInTransaction: <T>(fn: (tx: Executor) => Promise<T>) => Promise<T>,
): ScopedReader<K> & ScopedWriter<K> {
  const table: ErasedTable = tenantTables[name];
  const entity = name;

  async function selectRows(options?: FindOptions<K>): Promise<ErasedRow[]> {
    const where = scopeWhere(table, workspaceId, options?.where?.(tenantTables[name]));
    let query = executor.select().from(table).where(where).$dynamic();

    const order = options?.orderBy?.(tenantTables[name]);
    if (order) query = query.orderBy(...(Array.isArray(order) ? order : [order]));
    if (options?.limit !== undefined) query = query.limit(options.limit);
    if (options?.offset !== undefined) query = query.offset(options.offset);

    return query;
  }

  const reader: ScopedReader<K> = {
    async findMany(options) {
      return (await selectRows(options)) as TenantRow<K>[];
    },

    async findFirst(options) {
      const rows = await selectRows({ ...options, limit: 1 });
      return rows[0] as TenantRow<K> | undefined;
    },

    async findById(id) {
      const rows = await executor
        .select()
        .from(table)
        .where(scopeWhere(table, workspaceId, eq(table.id, id)))
        .limit(1);
      return rows[0] as TenantRow<K> | undefined;
    },

    async count(where) {
      const rows = await executor
        .select({ value: sql<number>`count(*)::int` })
        .from(table)
        .where(scopeWhere(table, workspaceId, where?.(tenantTables[name])));
      return rows[0]?.value ?? 0;
    },
  };

  const writer: ScopedWriter<K> = {
    async insert(values, action) {
      const [row] = await writer.insertMany([values], action ?? `${entity}.create`);
      if (!row) throw new Error(`${entity}: insert returned no row`);
      return row;
    },

    async insertMany(values, action) {
      if (values.length === 0) return [];
      const verb = action ?? `${entity}.create`;

      return runInTransaction(async (tx) => {
        const payload = values.map((v) => ({ ...v, workspaceId }));
        const inserted: ErasedRow[] = await tx.insert(table).values(payload).returning();

        for (const row of inserted) {
          await writeAudit(tx, workspaceId, actor, {
            action: verb,
            entity,
            entityId: typeof row["id"] === "string" ? row["id"] : null,
            before: null,
            after: redactForAudit(row),
          });
        }

        return inserted as TenantRow<K>[];
      });
    },

    async update(id, values, action) {
      const verb = action ?? `${entity}.update`;

      return runInTransaction(async (tx) => {
        const where = scopeWhere(table, workspaceId, eq(table.id, id));

        // Read the before-image inside the transaction. Reading it outside
        // would let a concurrent write slip between the two statements and
        // produce an audit record that never described reality.
        const existing: ErasedRow[] = await tx.select().from(table).where(where).limit(1);
        const before = existing[0];
        if (!before) return undefined;

        const updated: ErasedRow[] = await tx
          .update(table)
          .set(values)
          .where(where)
          .returning();
        const after = updated[0];
        if (!after) return undefined;

        const delta = auditDelta(before, after);
        // A no-op update still records that someone attempted the change.
        await writeAudit(tx, workspaceId, actor, {
          action: verb,
          entity,
          entityId: id,
          before: delta.before,
          after: delta.after,
        });

        return after as TenantRow<K>;
      });
    },

    async delete(id, action) {
      const verb = action ?? `${entity}.delete`;

      return runInTransaction(async (tx) => {
        const deleted: ErasedRow[] = await tx
          .delete(table)
          .where(scopeWhere(table, workspaceId, eq(table.id, id)))
          .returning();

        const row = deleted[0];
        if (!row) return false;

        await writeAudit(tx, workspaceId, actor, {
          action: verb,
          entity,
          entityId: id,
          before: redactForAudit(row),
          after: null,
        });
        return true;
      });
    },
  };

  return { ...reader, ...writer };
}

function build(workspaceId: string, actor: Actor, executor: Executor): ScopedDb {
  // Inside an open transaction, nested mutations must reuse it rather than
  // open a second connection — otherwise the audit row and the change it
  // describes could commit independently.
  const inTransaction = executor !== db;

  const runInTransaction = <T>(fn: (tx: Executor) => Promise<T>): Promise<T> =>
    inTransaction ? fn(executor) : db.transaction((tx) => fn(tx));

  const base = {
    workspaceId,
    actor,
    transaction<T>(fn: (tx: ScopedDb) => Promise<T>): Promise<T> {
      if (inTransaction) return fn(build(workspaceId, actor, executor));
      return db.transaction((tx) => fn(build(workspaceId, actor, tx)));
    },
  };

  const repositories: Record<string, unknown> = {};
  for (const name of Object.keys(tenantTables) as TenantTableName[]) {
    const repo = buildRepository(name, workspaceId, actor, executor, runInTransaction);
    // Read-only tables get the reader half only. The mutators are already
    // absent from `ScopedRepository<K>`; this keeps runtime and types in step.
    repositories[name] = readOnly.has(name)
      ? {
          findMany: repo.findMany,
          findFirst: repo.findFirst,
          findById: repo.findById,
          count: repo.count,
        }
      : repo;
  }

  return Object.assign(base, repositories) as ScopedDb;
}

/**
 * Opens a data-access handle bound to one workspace.
 *
 * @param workspaceId The tenant. Validated as a uuid so a malformed value
 *   fails here rather than becoming a query that quietly matches nothing.
 * @param actor Who is acting, recorded on every mutation. Defaults to the
 *   system actor for background jobs.
 */
export function scopedDb(workspaceId: string, actor: Actor = SYSTEM_ACTOR): ScopedDb {
  return build(workspaceIdSchema.parse(workspaceId), actor, db);
}
