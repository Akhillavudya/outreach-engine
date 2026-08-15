import type { PgBoss } from "pg-boss";

import { serverEnv } from "@/env";
import { flushSentry } from "@/server/clients/sentry";
import { closeDatabase, pingDatabase } from "@/server/db";

import { createBoss, ensureQueues } from "./boss";
import { calendarPushJob } from "./jobs/calendar-push";
import { calendarSyncJob } from "./jobs/calendar-sync";
import { enrollmentTickJob } from "./jobs/enrollment-tick";
import { instagramBatchTickJob } from "./jobs/instagram-batch-tick";
import { instagramScrapeJob } from "./jobs/instagram-scrape";
import { instagramWebcheckJob } from "./jobs/instagram-webcheck";
import { meetingBriefJob } from "./jobs/meeting-brief";
import { meetingTickJob } from "./jobs/meeting-tick";
import { webhookCalcomJob } from "./jobs/webhook-calcom";
import { messageRenderJob } from "./jobs/message-render";
import { messageSendJob } from "./jobs/message-send";
import { mailboxHealthcheckJob } from "./jobs/mailbox-healthcheck";
import { mailboxSyncJob } from "./jobs/mailbox-sync";
import { metricsRollupJob } from "./jobs/metrics-rollup";
import { replyClassifyJob } from "./jobs/reply-classify";
import { registerJob } from "./jobs/define";
import { errorFields, logger } from "./log";
import { QUEUES } from "./queues";

/**
 * The worker entry point — `PLAN.md` §2: "a **separate long-lived worker
 * process** (`apps/worker` or `src/worker/index.ts` run via `tsx`). Do not put
 * job execution in Next.js route handlers or serverless functions — scheduled
 * follow-ups and mailbox sync need a real worker with guaranteed execution."
 *
 * Run with `npm run worker`. Deployed as its own always-on service reading the
 * same `DATABASE_URL` as the app.
 *
 * Fifteen jobs are registered: §5's `enrollment.tick`, `message.render`,
 * `message.send`, `mailbox.healthcheck`, `mailbox.sync`, `reply.classify`,
 * `webhook.calcom` and `metrics.rollup`, plus Phase 8's `calendar.push`,
 * `calendar.sync`, `meeting.brief` and `meeting.tick`, plus `instagram.scrape`,
 * `instagram.webcheck` and `instagram.batch.tick`.
 * The rest arrive with the phases that need them, and a queue registered here
 * with no producer would be a worker that looks busier than it is.
 *
 * `instagram.scrape` is the one job that constrains where this process can run:
 * it drives Playwright, so the worker needs a machine with Chromium. That is
 * already true of the laptop this runs on, and is why `Dockerfile.worker`'s
 * Alpine base would not do.
 */

/** §5's cron for `mailbox.healthcheck`. */
const HEALTHCHECK_CRON = "0 * * * *";

/**
 * §5's cron for `mailbox.sync`.
 *
 * Two minutes is what makes §8 Phase 7's "replies appear within 2 minutes" a
 * fact rather than an aspiration. A quiet mailbox costs one `history.list` call
 * per pass, which returns nothing and is well inside Gmail's quota.
 */
const MAILBOX_SYNC_CRON = "*/2 * * * *";

/**
 * §5's cron for `enrollment.tick`.
 *
 * Five minutes is the resolution of every follow-up in the system. It is fine
 * because delays are measured in days: a step due at 09:00 goes out by 09:05,
 * and nothing about a cold email is improved by the other four minutes.
 */
const ENROLLMENT_TICK_CRON = "*/5 * * * *";

/**
 * §8 Phase 8's cron for `calendar.sync`.
 *
 * Five minutes rather than two: a calendar the operator edited by hand is not
 * urgent in the way an unanswered reply is, and each pass costs one Google
 * request per mailbox against a shared project quota.
 */
const CALENDAR_SYNC_CRON = "*/5 * * * *";

/**
 * §8 Phase 8's cron for `meeting.tick`.
 *
 * Fifteen minutes. Nothing it does is time-critical to the minute — a reminder
 * for tomorrow's call and a question about this morning's are both equally
 * useful whenever in the hour they appear.
 */
const MEETING_TICK_CRON = "*/15 * * * *";

/**
 * §5's cron for `metrics.rollup`.
 *
 * §5 specifies `0 3 * * *`, and this is every fifteen minutes — which includes
 * 03:00, so the nightly rebuild §5 asks for still happens. The extra passes
 * exist because §7's first metric is "positive replies **this week**", and a
 * view rebuilt only at 03:00 would answer that question about yesterday every
 * time the operator asked it on a Friday afternoon. `DECISIONS.md` D44 makes
 * this view the single source of every attributed number precisely so that the
 * page cannot contradict itself; the cost of that decision is that the view has
 * to be current, and this is that cost.
 *
 * A refresh is `CONCURRENTLY`, so it never blocks a page load, and on the
 * Phase 9 bench it is seconds against 100k messages — a duty cycle low enough
 * that the free tier does not notice (`docs/FREE_TIER.md`).
 */
const METRICS_ROLLUP_CRON = "*/15 * * * *";

/**
 * The cron for `instagram.webcheck`.
 *
 * Every ten minutes, taking a couple of hundred rows a pass. Frequent because
 * the *first* pass over a freshly scraped city is what fills a column the
 * operator is looking at right now; small because a website's status is stable
 * for weeks (see `WEBCHECK_TTL_MS`), so once the backlog is gone this settles
 * into a handful of probes an hour and then nothing at all.
 */
const INSTAGRAM_WEBCHECK_CRON = "*/10 * * * *";

/**
 * The cron for `instagram.batch.tick`.
 *
 * Every minute, and it is the safety net rather than the engine. A finished
 * search schedules the next tick itself, timed to the pacing gap, so this only
 * matters when that send did not happen — a worker killed mid-batch, a laptop
 * closed at 1am and opened at 9. Then this picks the night back up within a
 * minute, which is why a batch survives things a long-running job would not.
 *
 * Cheap when there is nothing to do: one indexed read of
 * `instagram_scrape_batches` by status, returning no rows.
 */
const INSTAGRAM_BATCH_TICK_CRON = "* * * * *";

async function main(): Promise<void> {
  const env = serverEnv();

  // Fail here, loudly, rather than inside the first job: a worker that starts
  // without a database is a process that looks healthy and does nothing.
  await pingDatabase();

  const boss = createBoss("worker");

  boss.on("error", (error: unknown) => {
    logger.error("queue error", { cause: error, ...errorFields(error) });
  });

  await boss.start();
  await ensureQueues(boss);

  await registerJob(boss, enrollmentTickJob);
  await registerJob(boss, messageRenderJob);
  await registerJob(boss, messageSendJob);
  await registerJob(boss, mailboxHealthcheckJob);
  await registerJob(boss, mailboxSyncJob);
  await registerJob(boss, replyClassifyJob);
  await registerJob(boss, webhookCalcomJob);
  await registerJob(boss, calendarPushJob);
  await registerJob(boss, calendarSyncJob);
  await registerJob(boss, meetingBriefJob);
  await registerJob(boss, meetingTickJob);
  await registerJob(boss, metricsRollupJob);
  await registerJob(boss, instagramScrapeJob);
  await registerJob(boss, instagramWebcheckJob);
  await registerJob(boss, instagramBatchTickJob);

  // Idempotent: pg-boss upserts the schedule by queue name, so a redeploy
  // replaces it rather than accumulating duplicates.
  await boss.schedule(QUEUES.mailboxHealthcheck, HEALTHCHECK_CRON, {}, { tz: "UTC" });
  await boss.schedule(QUEUES.mailboxSync, MAILBOX_SYNC_CRON, {}, { tz: "UTC" });
  // UTC rather than the workspace's zone: the tick itself is zone-agnostic, and
  // every window decision inside it is evaluated in the lead's or the mailbox's
  // timezone. A cron in local time would only add a second place to be wrong.
  await boss.schedule(QUEUES.enrollmentTick, ENROLLMENT_TICK_CRON, {}, { tz: "UTC" });
  await boss.schedule(QUEUES.calendarSync, CALENDAR_SYNC_CRON, {}, { tz: "UTC" });
  await boss.schedule(QUEUES.meetingTick, MEETING_TICK_CRON, {}, { tz: "UTC" });
  await boss.schedule(QUEUES.metricsRollup, METRICS_ROLLUP_CRON, {}, { tz: "UTC" });
  await boss.schedule(QUEUES.instagramWebcheck, INSTAGRAM_WEBCHECK_CRON, {}, { tz: "UTC" });
  await boss.schedule(QUEUES.instagramBatchTick, INSTAGRAM_BATCH_TICK_CRON, {}, { tz: "UTC" });

  logger.info("worker started", {
    concurrency: env.WORKER_CONCURRENCY,
    queues: [
      QUEUES.enrollmentTick,
      QUEUES.messageRender,
      QUEUES.messageSend,
      QUEUES.mailboxHealthcheck,
      QUEUES.mailboxSync,
      QUEUES.replyClassify,
      QUEUES.webhookCalcom,
      QUEUES.calendarPush,
      QUEUES.calendarSync,
      QUEUES.meetingBrief,
      QUEUES.meetingTick,
      QUEUES.metricsRollup,
      QUEUES.instagramScrape,
      QUEUES.instagramWebcheck,
      QUEUES.instagramBatchTick,
    ],
    nodeEnv: env.NODE_ENV,
  });

  installShutdownHandlers(boss);
}

/**
 * Graceful shutdown.
 *
 * `boss.stop({ graceful: true })` lets an in-flight job finish before the
 * process exits. That matters more here than in most workers: `message.send` is
 * mid-way through an operation with an external side effect, and killing it
 * between the Gmail call and the row update would leave a message that was
 * delivered but not recorded — which the operator would eventually re-send.
 */
function installShutdownHandlers(boss: PgBoss): void {
  let stopping = false;

  const shutdown = (signal: string): void => {
    if (stopping) {
      logger.warn("second signal received, exiting immediately", { signal });
      process.exit(1);
    }
    stopping = true;
    logger.info("shutting down", { signal });

    void (async () => {
      try {
        await boss.stop({ graceful: true, timeout: 30_000 });
        await closeDatabase();
        logger.info("shutdown complete");
        process.exit(0);
      } catch (cause) {
        logger.error("shutdown failed", { cause, ...errorFields(cause) });
        void exitAfterFlush(1);
      }
    })();
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  process.on("unhandledRejection", (reason) => {
    // Logged rather than swallowed, and not fatal: one rejected promise in a
    // job must not take down a process that is mid-send for another workspace.
    logger.error("unhandled rejection", { cause: reason, ...errorFields(reason) });
  });

  /**
   * An `uncaughtException` is different, and is the one case where exiting is
   * correct: the stack that threw is gone, so any state it was half-way through
   * mutating stays half-way. Continuing means running jobs on top of a process
   * whose invariants no longer hold — and `message.send` is a job with an
   * irreversible external side effect.
   *
   * So: report it, wait for the report to actually leave, then die and let the
   * platform restart a clean process. `flushSentry` is awaited here and nowhere
   * else, because this is the only place where not waiting loses the event.
   */
  process.on("uncaughtException", (cause) => {
    logger.fatal("uncaught exception", { cause, ...errorFields(cause) });
    void exitAfterFlush(1);
  });
}

/** Gives an in-flight alert a bounded moment to land before the process ends. */
async function exitAfterFlush(code: number): Promise<void> {
  try {
    await Promise.race([
      flushSentry(),
      new Promise((resolve) => setTimeout(resolve, 2_000)),
    ]);
  } catch {
    // Nothing left to report to.
  }
  process.exit(code);
}

main().catch((cause: unknown) => {
  logger.fatal("worker failed to start", { cause, ...errorFields(cause) });
  void exitAfterFlush(1);
});
