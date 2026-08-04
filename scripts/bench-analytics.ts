/**
 * Phase 9's time budget, measured.
 *
 * `PLAN.md` §8 Phase 9's Definition of Done: *"Rollup completes in under 30
 * seconds on 100k messages."* A budget nobody measures is a budget that quietly
 * stops holding, so this script builds a workspace of that size, times a real
 * `REFRESH MATERIALIZED VIEW CONCURRENTLY`, and deletes it again.
 *
 *   npm run bench:analytics
 *   npm run bench:analytics -- --messages 250000
 *
 * **On §0 rule 5.** "No fake seed data outside `scripts/seed-dev.ts`" is about
 * data that survives — rows an operator could later mistake for prospects and
 * email. Everything here is written into a workspace created for the run and
 * removed in a `finally`, and it refuses to touch a database that is not
 * local unless told twice. Nothing it writes outlives the measurement.
 *
 * The rows are bulk-inserted with `generate_series` rather than through
 * `scopedDb`: a hundred thousand round trips would measure the ORM, and what is
 * under test is the view's SQL.
 */

// Must come first: src/env.ts parses at module load.
import "./load-env";

import { sql } from "drizzle-orm";

import { closeDatabase, db } from "@/server/db";
import { FACT_VIEW } from "@/server/db/queries/analytics";
import { refreshMessageFacts } from "@/server/db/queries/rollup";
import { workspaces } from "@/server/db/schema";

/** §8 Phase 9's stated size, and its stated budget. */
const DEFAULT_MESSAGES = 100_000;
const BUDGET_MS = 30_000;

/** Five steps per lead, which is a longer sequence than §6's default of four. */
const STEPS = 5;

/** One reply per twenty sends, and one open per four. Roughly a real campaign. */
const REPLY_EVERY = 20;
const OPEN_EVERY = 4;

function arg(name: string, fallback: number): number {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = Number(process.argv[index + 1]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/**
 * Refuses to run against anything but a local database unless forced.
 *
 * The script writes a hundred thousand rows and then deletes a workspace. Both
 * halves are things nobody wants pointed at production by a stale `.env`.
 */
function assertLocal(): void {
  const url = process.env.DATABASE_URL ?? "";
  const local = /@(localhost|127\.0\.0\.1|host\.docker\.internal)[:/]/.test(url);
  if (local || process.argv.includes("--i-know-what-this-does")) return;

  throw new Error(
    `DATABASE_URL does not look local, so this benchmark will not run.\n` +
      `It writes bulk rows and deletes a workspace. If you really mean it, ` +
      `re-run with --i-know-what-this-does.`,
  );
}

async function main(): Promise<void> {
  assertLocal();

  const messageCount = arg("messages", DEFAULT_MESSAGES);
  const leadCount = Math.max(1, Math.ceil(messageCount / STEPS));

  const [workspace] = await db
    .insert(workspaces)
    .values({
      name: "analytics benchmark",
      slug: `bench-${Date.now()}`,
      timezone: "UTC",
    })
    .returning();
  if (!workspace) throw new Error("could not create the benchmark workspace");

  const ws = workspace.id;

  try {
    console.log(`seeding ${leadCount.toLocaleString()} leads…`);
    await db.execute(sql`
      insert into leads (id, workspace_id, first_name, email, source, consent_basis, acquired_at)
      select gen_random_uuid(), ${ws}, 'Bench ' || i,
             'bench-' || i || '-' || ${ws} || '@bench.invalid',
             'manual', 'legitimate_interest', now()
      from generate_series(1, ${leadCount}) i
    `);

    await db.execute(sql`
      insert into campaigns (id, workspace_id, name, status)
      values (gen_random_uuid(), ${ws}, 'benchmark', 'active')
    `);

    await db.execute(sql`
      insert into sequence_steps (id, workspace_id, campaign_id, step_index, channel, delay_days)
      select gen_random_uuid(), ${ws}, c.id, i - 1, 'email', (i - 1) * 3
      from campaigns c, generate_series(1, ${STEPS}) i
      where c.workspace_id = ${ws}
    `);

    await db.execute(sql`
      insert into enrollments (id, workspace_id, campaign_id, lead_id, status, current_step)
      select gen_random_uuid(), ${ws}, c.id, l.id, 'active', 0
      from leads l, campaigns c
      where l.workspace_id = ${ws} and c.workspace_id = ${ws}
    `);

    console.log(`seeding ${messageCount.toLocaleString()} messages…`);
    // Sends are spread over ninety days so `sent_day`, `sent_week` and
    // `cohort_week` all have realistic cardinality — a view whose every row
    // shared one date would not exercise the grouping the page does.
    await db.execute(sql`
      insert into messages (
        id, workspace_id, lead_id, enrollment_id, step_id, channel, direction,
        status, subject, sent_at, provider_thread_id, idempotency_key
      )
      select gen_random_uuid(), ${ws}, e.lead_id, e.id, s.id, 'email', 'outbound',
             'sent', 'step ' || s.step_index,
             now() - ((row_number() over ()) % 90) * interval '1 day'
                   + s.step_index * interval '3 day',
             'thread-' || e.lead_id,
             e.id || ':' || s.step_index
      from enrollments e
      join sequence_steps s
        on s.campaign_id = e.campaign_id and s.workspace_id = e.workspace_id
      where e.workspace_id = ${ws}
    `);

    console.log("seeding replies and opens…");
    await db.execute(sql`
      insert into replies (
        id, workspace_id, lead_id, from_email, received_at, intent, provider_message_id
      )
      select gen_random_uuid(), ${ws}, m.lead_id,
             'bench-reply-' || m.id || '@bench.invalid',
             m.sent_at + interval '2 day',
             (array['positive', 'neutral', 'not_interested', 'out_of_office'])[1 + (n % 4)]::reply_intent,
             'pm-' || m.id
      from (
        select m.*, row_number() over (order by m.id) as n
        from messages m where m.workspace_id = ${ws}
      ) m
      where m.n % ${REPLY_EVERY} = 0
    `);

    await db.execute(sql`
      insert into email_events (id, workspace_id, message_id, type, occurred_at)
      select gen_random_uuid(), ${ws}, m.id, 'open', m.sent_at + interval '1 hour'
      from (
        select m.*, row_number() over (order by m.id) as n
        from messages m where m.workspace_id = ${ws}
      ) m
      where m.n % ${OPEN_EVERY} = 0
    `);

    // The planner's statistics describe the tables as they were before this
    // script ran, and a refresh planned against stale statistics measures the
    // wrong thing — the same reasoning as `queries/maintenance.ts`.
    console.log("analysing…");
    for (const table of ["leads", "messages", "replies", "email_events", "enrollments"]) {
      await db.execute(sql.raw(`analyze ${table}`));
    }

    // Two runs. The first may be the very first population of the view and
    // cannot be concurrent; the second is what the cron actually does every
    // fifteen minutes, and is the number the budget is about.
    console.log("refreshing (warm-up)…");
    await refreshMessageFacts();

    console.log("refreshing (measured)…");
    const result = await refreshMessageFacts();

    const seconds = (result.durationMs / 1_000).toFixed(1);
    const verdict = result.durationMs <= BUDGET_MS ? "within" : "OVER";

    console.log("");
    console.log(`${FACT_VIEW}: ${result.rowCount.toLocaleString()} rows`);
    console.log(`refresh:    ${seconds}s (${verdict} the ${BUDGET_MS / 1_000}s budget)`);
    console.log(`concurrent: ${result.concurrent}`);

    if (result.durationMs > BUDGET_MS) {
      process.exitCode = 1;
    }
  } finally {
    // Every tenant table cascades from `workspaces`, so one delete removes the
    // whole benchmark. In a `finally` because a crash mid-seed must not leave
    // a hundred thousand rows behind.
    console.log("cleaning up…");
    await db.execute(sql`delete from workspaces where id = ${ws}`);
    await closeDatabase();
  }
}

main().catch((cause: unknown) => {
  console.error(cause);
  process.exit(1);
});
