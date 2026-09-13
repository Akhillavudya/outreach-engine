// Must come first: src/env.ts parses at module load.
import "./load-env";

import { createInterface } from "node:readline/promises";

import { sql } from "drizzle-orm";

import { db } from "../src/server/db";

/**
 * Deletes every prospect, campaign, message and generation — the clean half of
 * the pivot.
 *
 *   npm run db:reset-prospects
 *   npm run db:reset-prospects -- --yes          # skip the confirmation
 *
 * ## Why this exists
 *
 * The leads in this database were sourced to be sold websites. The system now
 * asks founders for work. Nothing about a dentist in Shillong is a useful row
 * for that, and leaving them in place is worse than merely untidy: they sit in
 * the same `leads` table the send path draws from, carry stages from a funnel
 * that no longer exists, and would eventually be mailed a pitch nobody wrote
 * for them.
 *
 * ## What it keeps
 *
 * The workspace, its users, its mailboxes, its tags and saved views, and the
 * `ai_prompts` rows. Those are configuration — the thing you would have to
 * rebuild by hand, and none of it is audience-specific. A reset that also wiped
 * the prompts would leave the app in the one state it cannot recover from
 * without a re-seed (`personalise.ts` has no fallback).
 *
 * `audit_log` is kept too, deliberately. It is the record of who did what, and
 * a record that is deleted whenever the data it describes is deleted is not an
 * audit trail. Its rows point at ids that no longer resolve, which is correct:
 * the event happened.
 *
 * `webhook_events` is kept for a different reason: it is an idempotency ledger,
 * not data. Emptying it would let a Cal.com webhook that has already been
 * processed be accepted a second time if the provider ever replays it. The rows
 * are tiny and reference nothing, so there is no reason to take that trade.
 *
 * ## Order
 *
 * One statement, one transaction, children before parents. `TRUNCATE ... CASCADE`
 * would be shorter and is deliberately not used: cascade would follow foreign
 * keys into tables this script has not named and has not reasoned about, and
 * the first time that mattered would be the first time someone added a table.
 * Naming every table means adding one to the schema without adding it here
 * leaves rows behind — which is noticed — rather than silently destroying rows
 * nobody intended to touch.
 */

/** Children first. Every table here holds audience data and nothing else. */
const TABLES = [
  // Sending and its telemetry
  "email_events",
  "daily_send_counters",
  "replies",
  "messages",
  "threads",
  "suppressions",
  // Campaign membership and the campaigns themselves
  "enrollments",
  "sequence_steps",
  "campaigns",
  // Meetings and the work they generated
  "tasks",
  "meetings",
  // The AI's record of what it wrote for whom
  "ai_generations",
  // Activity, then the prospects themselves
  "activities",
  "lead_tags",
  "imports",
  "leads",
  "companies",
  // Aggregates derived entirely from the rows above
  "metrics_rollups",
] as const;

async function confirm(): Promise<boolean> {
  if (process.argv.includes("--yes")) return true;

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(
      "\nThis permanently deletes every lead, campaign, message and meeting.\nWorkspaces, users, mailboxes, tags and prompts are kept.\n\nType DELETE to continue: ",
    );
    return answer.trim() === "DELETE";
  } finally {
    rl.close();
  }
}

async function countRows(table: string): Promise<number> {
  // postgres.js returns the rows as the result itself, not under `.rows`.
  const rows = await db.execute<{ count: string }>(
    sql`select count(*)::text as count from ${sql.identifier(table)}`,
  );
  return Number(rows[0]?.count ?? 0);
}

async function main(): Promise<void> {
  const before = new Map<string, number>();
  for (const table of TABLES) {
    before.set(table, await countRows(table));
  }

  const total = [...before.values()].reduce((sum, n) => sum + n, 0);

  console.log("\nRows that will be deleted:\n");
  for (const [table, count] of before) {
    if (count > 0) console.log(`  ${table.padEnd(22)} ${count}`);
  }
  if (total === 0) {
    console.log("  (nothing — already empty)\n");
    return;
  }
  console.log(`  ${"".padEnd(22)} ${"─".repeat(6)}`);
  console.log(`  ${"total".padEnd(22)} ${total}\n`);

  if (!(await confirm())) {
    console.log("\nCancelled. Nothing was deleted.");
    return;
  }

  // One transaction: a reset that half-succeeded would leave messages pointing
  // at leads that no longer exist, which is a worse state than either end.
  await db.transaction(async (tx) => {
    for (const table of TABLES) {
      await tx.execute(sql`delete from ${sql.identifier(table)}`);
    }
  });

  console.log("\nDeleted. Remaining:\n");
  for (const table of TABLES) {
    const count = await countRows(table);
    if (count > 0) console.log(`  ${table.padEnd(22)} ${count}  ← not empty`);
  }
  console.log("  (all listed tables empty)\n");
  console.log("Kept: workspaces, users, mailboxes, tags, saved views, prompts, audit log.");
}

main()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
