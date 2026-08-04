import "server-only";

import { sql } from "drizzle-orm";

import { db } from "../index";
import { metricsRollups } from "../schema";
import { FACT_VIEW } from "./analytics";

/**
 * Rebuilding the analytics fact view — `PLAN.md` §5's `metrics.rollup`.
 *
 * Not workspace-scoped, and it cannot be: a materialised view is one object
 * covering every tenant and Postgres refreshes it whole. It reads no tenant
 * data into this process and returns none — a duration and a row count — so
 * there is nothing here for §0 rule 9 to guard.
 */

export interface RollupResult {
  durationMs: number;
  rowCount: number;
  /** False only on the very first run. See {@link refreshMessageFacts}. */
  concurrent: boolean;
}

/**
 * Whether the view holds data yet.
 *
 * `CREATE MATERIALIZED VIEW … WITH NO DATA` leaves it unpopulated, and
 * `REFRESH … CONCURRENTLY` on an unpopulated view is an error, not a no-op. So
 * the first run after the migration has to be a plain refresh; every run after
 * it is concurrent. Reading `pg_class.relispopulated` is how Postgres itself
 * tells the two apart.
 */
async function isPopulated(): Promise<boolean> {
  const rows = await db.execute<{ relispopulated: boolean }>(
    sql`select relispopulated from pg_class where relname = ${FACT_VIEW} and relkind = 'm'`,
  );
  return rows[0]?.relispopulated ?? false;
}

/**
 * Refreshes `mv_message_facts` and records when it happened.
 *
 * **Concurrently, once it can be.** A plain refresh takes an ACCESS EXCLUSIVE
 * lock for its whole duration, so every analytics page load would block behind
 * the rollup. `CONCURRENTLY` builds the new contents beside the old ones and
 * swaps — readers see the previous rollup throughout and never a partial one.
 * It needs the unique index on `message_id` that migration 0009 creates.
 *
 * **Idempotent** (§0 rule 7) in the strongest sense available: the view is
 * derived entirely from other tables, so running this twice produces the same
 * rows the first run did. There is nothing to key on because there is nothing
 * to duplicate.
 *
 * **Not in a transaction.** `REFRESH … CONCURRENTLY` cannot run inside one, and
 * the timestamp write that follows is deliberately separate: if the refresh
 * succeeded and the bookkeeping failed, the numbers are still correct and the
 * page merely reports itself staler than it is. The reverse — claiming a
 * refresh that did not happen — is the failure worth avoiding.
 */
export async function refreshMessageFacts(): Promise<RollupResult> {
  const concurrent = await isPopulated();
  const started = Date.now();

  // `sql.raw` because REFRESH takes an identifier, which cannot be a bind
  // parameter. `FACT_VIEW` is a module constant, never caller input, so no
  // value crosses into the statement text.
  await db.execute(
    sql.raw(`refresh materialized view ${concurrent ? "concurrently " : ""}${FACT_VIEW}`),
  );

  const durationMs = Date.now() - started;

  const counted = await db.execute<{ count: number }>(
    sql.raw(`select count(*)::int as count from ${FACT_VIEW}`),
  );
  const rowCount = counted[0]?.count ?? 0;

  await db
    .insert(metricsRollups)
    .values({ viewName: FACT_VIEW, refreshedAt: new Date(), durationMs, rowCount })
    .onConflictDoUpdate({
      target: metricsRollups.viewName,
      set: { refreshedAt: new Date(), durationMs, rowCount, updatedAt: new Date() },
    });

  return { durationMs, rowCount, concurrent };
}
