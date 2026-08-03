import "server-only";

import { sql } from "drizzle-orm";

import { db } from "../index";

/**
 * Planner-statistics maintenance for the tables a bulk write lands in.
 *
 * **Why this exists.** Phase 3's Definition of Done is that 10,000 leads
 * paginate in under 300ms, and `searchLeads` is built to hold that: it pages
 * ids first, so the per-row subqueries only ever run for the fifty rows a page
 * actually returns. That shape depends entirely on the planner knowing roughly
 * how many rows the filter matches. Immediately after an import it does not —
 * `pg_class.reltuples` still describes the table as it was before the file
 * landed — and the planner picks a shape whose cost grows with the offset.
 *
 * Measured against the Phase 3 fixture, 10,000 freshly imported leads, page 100
 * of 50:
 *
 * | statistics    | page 1 | page 50 | page 100 | page 199 |
 * |---------------|--------|---------|----------|----------|
 * | stale         | 165ms  | 1,750ms | 3,100ms  | 6,000ms  |
 * | after ANALYZE | 11ms   | 12ms    | 12ms     | 13ms     |
 *
 * Autovacuum would fix this on its own, but not soon enough to matter: its nap
 * is 60 seconds by default and the operator opens the grid the moment the
 * import finishes. That minute is exactly the window this closes.
 *
 * `ANALYZE` takes no lock that blocks readers or writers, samples rather than
 * scans, and runs in well under a second at this size — so it is cheap enough
 * to do unconditionally at the end of a run rather than behind a row-count
 * threshold that would itself need tuning.
 */

/**
 * Tables an import writes enough rows to invalidate. Named literally rather
 * than derived: `ANALYZE` takes an identifier that cannot be parameterised, so
 * a fixed list is what keeps this away from string-built SQL.
 */
const BULK_WRITTEN_TABLES = ["leads", "companies", "lead_tags", "activities"] as const;

/**
 * Brings the planner's statistics up to date after a bulk write.
 *
 * Not workspace-scoped, and cannot be: statistics are a property of the table,
 * not of the rows one tenant owns. It reads no tenant data and returns none —
 * `ANALYZE` reports nothing — so there is nothing here for §0 rule 9 to guard.
 *
 * Failure is swallowed deliberately. This is an optimisation applied after the
 * import has already committed and been marked complete; turning a permissions
 * error on `ANALYZE` into a failed import would report a successful run as
 * broken, which is a worse outcome than a slow first page.
 */
export async function refreshLeadStatistics(): Promise<void> {
  for (const table of BULK_WRITTEN_TABLES) {
    try {
      await db.execute(sql.raw(`analyze ${table}`));
    } catch {
      // Intentionally ignored — see above.
    }
  }
}
