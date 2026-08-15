/**
 * Mines `phone` and `area` out of the bios already in `instagram_prospects`.
 *
 * Migration 0012 added both columns and could not fill them: the extraction is a
 * pile of regexes and heuristics in `src/server/instagram/mine.ts`, which is
 * TypeScript, and porting it to PL/pgSQL to run once would mean maintaining two
 * copies of the one piece of logic in this feature most likely to need tuning.
 * So the migration adds the columns and this fills them.
 *
 * New prospects need none of this — the scraper mines on the way in. This is
 * purely for the rows found before the columns existed.
 *
 * Idempotent (§0 rule 7). Only ever fills a null: a phone number the operator
 * corrected by hand is never overwritten by a re-run, and re-running after
 * tuning the miner picks up exactly the rows that were previously unmatched.
 * Pass `--force` to re-mine every row, which is what you want after changing
 * `mine.ts` in a way that should *replace* earlier extractions.
 *
 *   npm run backfill:instagram              # local, fills nulls only
 *   npm run backfill:instagram:prod         # production
 *   npm run backfill:instagram -- --force   # re-mine everything
 *   npm run backfill:instagram -- --dry-run # report, change nothing
 */

// Must come first: src/env.ts parses at module load.
import "./load-env";

import { and, asc, eq, gt, isNotNull, isNull, or, sql } from "drizzle-orm";

import { db } from "../src/server/db";
import { instagramProspects } from "../src/server/db/schema";
import { mineBio } from "../src/server/instagram/mine";

/** Rows per pass. Bounded so a large list does not become one enormous result. */
const BATCH = 500;

async function main(): Promise<void> {
  const force = process.argv.includes("--force");
  const dryRun = process.argv.includes("--dry-run");

  console.log(
    `Backfilling Instagram prospects — ${force ? "re-mining every row" : "filling blanks only"}` +
      `${dryRun ? " (dry run, nothing will be written)" : ""}.`,
  );

  const stats = { scanned: 0, phone: 0, area: 0, unchanged: 0 };
  /**
   * A keyset cursor, not an offset.
   *
   * The rows this loop reads are the rows it is about to modify, and a filled
   * row drops straight out of the `phone is null or area is null` filter — so
   * every write shifts the remaining rows underneath an offset, and paging by
   * one would skip whatever slid past the boundary. Resetting the offset to zero
   * instead is worse: the rows the miner found nothing in stay in the filter for
   * ever, and the loop never ends. Ordering by `id` and asking for the next id
   * after the last one seen is stable under both.
   */
  let cursor: string | null = null;

  for (;;) {
    const filter = force
      ? isNotNull(instagramProspects.bio)
      : and(
          isNotNull(instagramProspects.bio),
          or(isNull(instagramProspects.phone), isNull(instagramProspects.area)),
        );

    const rows = await db
      .select({
        id: instagramProspects.id,
        bio: instagramProspects.bio,
        place: instagramProspects.place,
        phone: instagramProspects.phone,
        area: instagramProspects.area,
      })
      .from(instagramProspects)
      .where(cursor === null ? filter : and(filter, gt(instagramProspects.id, cursor)))
      .orderBy(asc(instagramProspects.id))
      .limit(BATCH);

    if (rows.length === 0) break;

    for (const row of rows) {
      stats.scanned += 1;
      const mined = mineBio(row.bio, row.place);

      const patch: { phone?: string | null; area?: string | null } = {};
      if (mined.phone && (force || !row.phone)) patch.phone = mined.phone;
      if (mined.area && (force || !row.area)) patch.area = mined.area;

      if (Object.keys(patch).length === 0) {
        stats.unchanged += 1;
        continue;
      }

      if (patch.phone !== undefined) stats.phone += 1;
      if (patch.area !== undefined) stats.area += 1;

      if (!dryRun) {
        // Written directly rather than through `scopedDb`, which is the reason
        // this is a script and not an action: a backfill spans every workspace,
        // and the scoped layer has no representation for that by design. It also
        // means no `auditLog` row per update — correct here, since attributing
        // several thousand mechanical writes to a system actor would bury the
        // operator's own history under them.
        await db
          .update(instagramProspects)
          .set(patch)
          .where(eq(instagramProspects.id, row.id));
      }
    }

    cursor = rows[rows.length - 1]?.id ?? null;
    if (cursor === null) break;
    console.log(`  …${stats.scanned} rows scanned`);
  }

  console.log(
    `\nDone. ${stats.scanned} bios read · ${stats.phone} phone numbers · ` +
      `${stats.area} areas · ${stats.unchanged} had nothing to give.`,
  );

  if (!dryRun) {
    const [remaining] = await db
      .select({ value: sql<number>`count(*)::int` })
      .from(instagramProspects)
      .where(isNull(instagramProspects.webCheckedAt));
    console.log(
      `${remaining?.value ?? 0} prospects still need a website check — the worker's ` +
        `\`instagram.webcheck\` cron will get to them, or press “Check websites” on /instagram.`,
    );
  }

  process.exit(0);
}

main().catch((cause: unknown) => {
  console.error("Backfill failed:", cause);
  process.exit(1);
});
