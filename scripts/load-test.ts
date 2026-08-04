// Must come first: src/env.ts parses at module load.
import "./load-env";

import { sql } from "drizzle-orm";

import { renderMessage } from "@/server/campaigns/render";
import { runEnrollmentTick } from "@/server/campaigns/tick";
import type { GmailClient } from "@/server/clients/google";
import { closeDatabase, db } from "@/server/db";
import { scopedDb, SYSTEM_ACTOR } from "@/server/db/scoped";
import { workspaces } from "@/server/db/schema";
import { storeTokens } from "@/server/sending/mailbox";
import { sendMessage } from "@/server/sending/send";

/**
 * Phase 10's load test — `PLAN.md` §8: *"Load test at 5,000 leads and 500
 * sends/day."*
 *
 *   npm run loadtest
 *   npm run loadtest -- --leads 500 --cap 100
 *
 * **What this measures, and why it is not a database benchmark.**
 * `scripts/bench-analytics.ts` already covers "can Postgres do this much work";
 * this covers something else, and it is the thing that actually matters at
 * volume. §3.3's safety rules — the daily cap, the warm-up ramp, the sending
 * window, stop-on-reply — are the difference between a system that runs for two
 * years and one that gets the operator's domain blacklisted in six weeks. Every
 * one of them is a rule that only fails *under load*: a cap that holds for ten
 * sends and leaks at five hundred is a cap that has never been tested.
 *
 * So this drives the real `enrollment.tick`, the real `message.render` and the
 * real `message.send` — every check, every counter, every status transition
 * against a real Postgres — and fakes exactly one thing: the Gmail call. That
 * is the same boundary `tests/integration/gmail.ts` draws, for the same reason.
 *
 * **On §0 rule 5** ("no fake seed data outside `scripts/seed-dev.ts`"). Nothing
 * written here survives: everything goes into a workspace created for the run
 * and removed in a `finally`, addresses are `.invalid` (RFC 2606, a TLD
 * guaranteed never to resolve), and the script refuses a non-local database
 * unless told twice. The same argument `bench-analytics.ts` makes.
 */

const DEFAULT_LEADS = 5_000;
/** §8 Phase 10's stated rate. */
const DEFAULT_CAP = 500;
/** §6's default sequence: day 0, then +3, +7, +14. */
const DELAYS = [0, 3, 7, 14];

const DAY_MS = 86_400_000;

function arg(name: string, fallback: number): number {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = Number(process.argv[index + 1]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/**
 * Refuses to run against anything but a local database unless forced.
 *
 * It writes thousands of rows and then drops a workspace. Neither is something
 * anyone wants pointed at production by a stale `.env.local`.
 */
function assertLocal(): void {
  const url = process.env.DATABASE_URL ?? "";
  const local = /@(localhost|127\.0\.0\.1|host\.docker\.internal)[:/]/.test(url);
  if (local || process.argv.includes("--i-know-what-this-does")) return;

  throw new Error(
    `DATABASE_URL does not look local, so this load test will not run.\n` +
      `It writes thousands of rows and drops a workspace. If you really mean ` +
      `it, re-run with --i-know-what-this-does.`,
  );
}

/** Counts sends instead of making them. Never fails, so the cap is the only limit. */
function fakeGmail(): GmailClient & { count: number } {
  const state = {
    count: 0,
    async send() {
      state.count += 1;
      return {
        messageId: `load-msg-${state.count}`,
        threadId: `load-thread-${state.count}`,
      };
    },
  };
  return state;
}

interface Timing {
  label: string;
  ms: number;
}

async function time<T>(label: string, fn: () => Promise<T>, into: Timing[]): Promise<T> {
  const startedAt = Date.now();
  const value = await fn();
  into.push({ label, ms: Date.now() - startedAt });
  return value;
}

/** One tick plus the render and send it fans out to, all inline on `now`. */
async function pump(now: Date, gmail: GmailClient) {
  return runEnrollmentTick({
    now,
    async onMessageCreated({ workspaceId, messageId }) {
      const scoped = scopedDb(workspaceId, SYSTEM_ACTOR);
      await renderMessage(scoped, messageId, {
        now,
        async onReadyToSend() {
          // `ignoreSpacing`: §3.3's 45–240s jitter reads the counter row's
          // wall-clock timestamp, which a simulated clock does not control.
          // The cap, the ramp and the window are all still live — only the
          // pacing deferral is bypassed, and pacing is not what is under test.
          await sendMessage(scoped, messageId, { gmail, now, ignoreSpacing: true });
        },
      });
    },
    async onMessageRevived({ workspaceId, messageId }) {
      const scoped = scopedDb(workspaceId, SYSTEM_ACTOR);
      await sendMessage(scoped, messageId, { gmail, now, ignoreSpacing: true });
    },
  });
}

/** Ticks until nothing more is dispatched, so a day runs to completion. */
async function runDay(now: Date, gmail: GmailClient): Promise<number> {
  let passes = 0;
  for (;;) {
    const result = await pump(now, gmail);
    passes += 1;
    if (result.dispatched === 0 && result.revived === 0) return passes;
    // A guard against a bug turning this into an infinite loop rather than a
    // failed assertion — 200 passes is far more than 5,000 leads can need.
    if (passes > 200) throw new Error("tick did not settle after 200 passes");
  }
}

interface Counts {
  sent: number;
  scheduled: number;
  skipped: number;
  draft: number;
  failed: number;
}

async function messageCounts(workspaceId: string): Promise<Counts> {
  const rows = await db.execute<{ status: string; n: string }>(sql`
    select status::text as status, count(*)::text as n
    from messages where workspace_id = ${workspaceId}
    group by status
  `);

  const counts: Counts = { sent: 0, scheduled: 0, skipped: 0, draft: 0, failed: 0 };
  for (const row of rows) {
    if (row.status in counts) counts[row.status as keyof Counts] = Number(row.n);
  }
  return counts;
}

/**
 * Distinct reasons messages did not go out.
 *
 * A load test that reports "500 failed" and not why is a load test that costs
 * an hour to act on. `skipReason` and `error` are exactly what §3.3 requires
 * `message.send` to record instead of dropping anything silently, so this is
 * reading back the thing the engine already promises to write.
 */
async function failureReasons(
  workspaceId: string,
): Promise<{ status: string; reason: string; n: number }[]> {
  const rows = await db.execute<{ status: string; reason: string | null; n: string }>(sql`
    select status::text as status,
           coalesce(skip_reason::text, error, '(none recorded)') as reason,
           count(*)::text as n
    from messages
    where workspace_id = ${workspaceId} and status in ('failed', 'skipped', 'draft')
    group by 1, 2
    order by count(*) desc
    limit 5
  `);

  return rows.map((row) => ({
    status: row.status,
    reason: row.reason ?? "(none recorded)",
    n: Number(row.n),
  }));
}

async function counterFor(mailboxId: string): Promise<number> {
  const rows = await db.execute<{ total: string }>(sql`
    select coalesce(sum(sent_count), 0)::text as total
    from daily_send_counters where mailbox_id = ${mailboxId}
  `);
  return Number(rows[0]?.total ?? 0);
}

/* -------------------------------------------------------------------------
 * Assertions
 * ---------------------------------------------------------------------- */

const failures: string[] = [];

function check(condition: boolean, description: string, detail = ""): void {
  if (condition) {
    console.log(`  ok    ${description}`);
  } else {
    console.log(`  FAIL  ${description}${detail ? ` — ${detail}` : ""}`);
    failures.push(description);
  }
}

/* -------------------------------------------------------------------------
 * The run
 * ---------------------------------------------------------------------- */

async function main(): Promise<void> {
  assertLocal();

  const leadCount = arg("leads", DEFAULT_LEADS);
  const dailyCap = arg("cap", DEFAULT_CAP);
  const timings: Timing[] = [];

  const T0 = new Date("2026-08-04T09:00:00.000Z");
  /**
   * The same instant, as a string, for the raw `sql` templates below.
   *
   * A parameter inside a raw fragment carries no column, so Drizzle has no
   * mapper to run and hands the `Date` to postgres.js untouched — which throws.
   * It is the identical bug this phase fixed in `pastMeetings`, and it is worth
   * naming rather than quietly working around: raw SQL and `Date` do not mix
   * anywhere in this codebase.
   */
  const T0_SQL = T0.toISOString();

  const [workspace] = await db
    .insert(workspaces)
    .values({
      name: "load test",
      slug: `loadtest-${Date.now()}`,
      timezone: "UTC",
      // §3.2 refuses to send without one, so this is not optional furniture.
      postalAddress: "Load Test Ltd, 1 Example Street, London EC1A 1AA",
      sendingPaused: false,
    })
    .returning();
  if (!workspace) throw new Error("could not create the load-test workspace");

  const ws = workspace.id;
  const data = scopedDb(ws, SYSTEM_ACTOR);

  console.log(`load test — ${leadCount.toLocaleString()} leads, cap ${dailyCap}/day\n`);

  try {
    /* --- seed ------------------------------------------------------- */

    await time(
      "seed",
      async () => {
        // Bulk SQL rather than `scopedDb`: five thousand round trips would
        // measure the ORM, and what is under test is the sending engine.
        await db.execute(sql`
          insert into companies (id, workspace_id, name, domain)
          select gen_random_uuid(), ${ws}, 'Load Co ' || i, 'load-' || i || '-' || ${ws} || '.invalid'
          from generate_series(1, ${leadCount}) i
        `);

        await db.execute(sql`
          insert into leads (id, workspace_id, company_id, first_name, last_name, title,
                             email, email_status, source, consent_basis, acquired_at, stage)
          select gen_random_uuid(), ${ws}, c.id, 'Load', 'Lead ' || c.name, 'Head of Ops',
                 'load-' || row_number() over (order by c.name) || '-' || ${ws} || '@load.invalid',
                 'valid', 'manual', 'legitimate_interest', now(), 'ready'
          from companies c where c.workspace_id = ${ws}
        `);
      },
      timings,
    );

    // `mailboxes.userId` is not null — a mailbox belongs to the person whose
    // Google grant it holds, which is the whole basis on which it may send.
    const operator = await data.users.insert({
      email: `operator-${Date.now()}@load.invalid`,
      name: "Load Test Operator",
      role: "owner",
    });

    const mailbox = await data.mailboxes.insert({
      userId: operator.id,
      provider: "gmail",
      email: `load-${Date.now()}@load.invalid`,
      status: "healthy",
      dailyCap,
      // No ramp: the warm-up is asserted separately below, and leaving it on
      // here would cap day one at ten and measure nothing.
      warmupStartedAt: null,
      windowStart: 0,
      windowEnd: 1440,
      sendingDays: [1, 2, 3, 4, 5, 6, 7],
      timezone: "UTC",
    });

    await storeTokens(data, mailbox.id, {
      accessToken: "load-test-access-token",
      refreshToken: "load-test-refresh-token",
      expiresAt: new Date(T0.getTime() + 365 * DAY_MS),
      scope: "https://www.googleapis.com/auth/gmail.send",
    });

    const campaign = await data.campaigns.insert({
      name: "load test campaign",
      status: "active",
      mailboxId: mailbox.id,
      stopOnReply: true,
      requireApproval: false,
      windowStart: 0,
      windowEnd: 1440,
    });

    for (const [index, delayDays] of DELAYS.entries()) {
      await data.sequenceSteps.insert({
        campaignId: campaign.id,
        stepIndex: index,
        channel: "email",
        delayDays,
        subjectTemplate: "Quick question about {{company}}",
        bodyTemplate: "Hi {{firstName}} — a short note about {{company}}.",
        useAi: false,
      });
    }

    /* --- one suppressed address, to prove the check runs at volume ---- */

    const suppressedLead = await db.execute<{ id: string; email: string }>(sql`
      select id, email::text as email from leads
      where workspace_id = ${ws} order by email limit 1
    `);
    const suppressed = suppressedLead[0];
    if (!suppressed) throw new Error("no lead to suppress");

    await db.execute(sql`
      insert into suppressions (id, workspace_id, email_hash, reason)
      values (gen_random_uuid(), ${ws},
              encode(digest(lower(${suppressed.email}), 'sha256'), 'hex'), 'unsubscribed')
    `);

    /* --- enrol ------------------------------------------------------- */

    await time(
      "enrol",
      () =>
        db.execute(sql`
          insert into enrollments (id, workspace_id, campaign_id, lead_id, status,
                                   current_step, next_run_at, enrolled_at)
          select gen_random_uuid(), ${ws}, ${campaign.id}, l.id, 'active', 0,
                 ${T0_SQL}::timestamptz, ${T0_SQL}::timestamptz
          from leads l where l.workspace_id = ${ws}
        `),
      timings,
    );

    /* --- day one ----------------------------------------------------- */

    const gmail = fakeGmail();
    const passes = await time("day 1", () => runDay(T0, gmail), timings);

    const day1 = await messageCounts(ws);
    const day1Counter = await counterFor(mailbox.id);

    console.log(`\nday 1 — ${passes} tick passes`);
    console.log(
      `  sent ${day1.sent}, scheduled ${day1.scheduled}, skipped ${day1.skipped}, ` +
        `draft ${day1.draft}, failed ${day1.failed}`,
    );

    const reasons = await failureReasons(ws);
    if (reasons.length > 0) {
      console.log(`\n  why the rest did not go out:`);
      for (const { status, reason, n } of reasons) {
        console.log(`    ${String(n).padStart(6)}  ${status.padEnd(9)} ${reason}`);
      }
    }
    console.log("");

    check(
      day1.sent === dailyCap,
      `exactly ${dailyCap} sends landed on day one`,
      `sent ${day1.sent}`,
    );
    check(
      gmail.count === dailyCap,
      "the Gmail client was called once per send, and no more",
      `called ${gmail.count}`,
    );
    check(
      day1Counter === dailyCap,
      "the atomic counter matches the messages actually sent",
      `counter ${day1Counter} vs ${day1.sent}`,
    );
    check(day1.failed === 0, "no send failed", `${day1.failed} failed`);

    // §3.2: the suppression check runs immediately before the API call, so a
    // suppressed address must never reach the client however busy the queue is.
    const suppressedSent = await db.execute<{ n: string }>(sql`
      select count(*)::text as n from messages
      where workspace_id = ${ws} and lead_id = ${suppressed.id} and status = 'sent'
    `);
    check(
      Number(suppressedSent[0]?.n ?? 0) === 0,
      "the suppressed address was never sent to",
    );

    /* --- day two: the rest are still there, not dropped -------------- */

    const T1 = new Date(T0.getTime() + DAY_MS);
    await time("day 2", () => runDay(T1, gmail), timings);

    const day2 = await messageCounts(ws);
    console.log(`\nday 2 — sent ${day2.sent} cumulative\n`);

    check(
      day2.sent === dailyCap * 2,
      `the cap held again on day two (${dailyCap * 2} cumulative)`,
      `sent ${day2.sent}`,
    );
    // The important half of a rate limit: what it refuses must come back, not
    // vanish. A cap that silently drops the overflow is a cap that loses leads.
    check(
      day2.sent + day2.scheduled + day2.draft + day2.skipped >= leadCount,
      "every lead is still accounted for — nothing was silently dropped",
    );

    /* --- the warm-up ramp -------------------------------------------- */

    // §3.3: "day 1 = 10 sends, +5/day". Stored as a function of
    // `warmupStartedAt` so it cannot be bypassed by editing one field — which
    // is exactly the claim worth checking against a real row.
    await data.mailboxes.update(mailbox.id, { warmupStartedAt: T0 });
    await db.execute(
      sql`delete from daily_send_counters where mailbox_id = ${mailbox.id}`,
    );
    await db.execute(sql`
      update enrollments set status = 'active', current_step = 0, next_run_at = ${T0_SQL}::timestamptz
      where workspace_id = ${ws}
    `);
    await db.execute(sql`delete from messages where workspace_id = ${ws}`);

    const rampGmail = fakeGmail();
    await time("warm-up day 1", () => runDay(T0, rampGmail), timings);

    check(
      rampGmail.count === 10,
      "the warm-up ramp holds day one to 10 sends, not the configured cap",
      `sent ${rampGmail.count}`,
    );

    /* --- the kill switch --------------------------------------------- */

    await db.execute(sql`update workspaces set sending_paused = true where id = ${ws}`);
    await db.execute(sql`
      update enrollments set status = 'active', next_run_at = ${T0_SQL}::timestamptz
      where workspace_id = ${ws}
    `);

    const pausedGmail = fakeGmail();
    await runDay(new Date(T0.getTime() + DAY_MS), pausedGmail);

    check(
      pausedGmail.count === 0,
      "the global kill switch stops every send, immediately",
      `sent ${pausedGmail.count}`,
    );

    /* --- timings ------------------------------------------------------ */

    console.log(`\ntimings`);
    for (const { label, ms } of timings) {
      console.log(`  ${label.padEnd(16)} ${(ms / 1000).toFixed(1)}s`);
    }

    const sendPhase = timings.find((t) => t.label === "day 1");
    if (sendPhase) {
      // Per *enrollment considered*, not per send. Day one walks every due
      // enrollment and refuses most of them once the cap is reached, so
      // dividing by sends would flatter the number by however far the backlog
      // exceeds the cap — and the walk is the part that grows with the lead
      // count, which is what this test exists to size.
      console.log(
        `\n  ${(sendPhase.ms / leadCount).toFixed(1)}ms per enrollment considered ` +
          `(${leadCount.toLocaleString()} due, ${day1.sent} sent, ${day1.skipped} refused)`,
      );
      console.log(
        `  a real day at this cap is ${day1.sent} sends — the rest of the walk is ` +
          `the backlog the cap is holding back`,
      );
    }

    console.log(
      failures.length === 0
        ? `\nAll checks passed.`
        : `\n${failures.length} check(s) FAILED:\n  ${failures.join("\n  ")}`,
    );
  } finally {
    // Everything, always — including after a failed assertion.
    await db.delete(workspaces).where(sql`${workspaces.id} = ${ws}`);
  }
}

main()
  .then(async () => {
    await closeDatabase();
    process.exit(failures.length === 0 ? 0 : 1);
  })
  .catch(async (cause: unknown) => {
    console.error(`\nload test failed: ${cause instanceof Error ? cause.stack : cause}`);
    await closeDatabase();
    process.exit(1);
  });
