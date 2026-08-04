import type { PgBoss } from "pg-boss";

import { serverEnv } from "@/env";
import { closeDatabase, pingDatabase } from "@/server/db";

import { createBoss, ensureQueues } from "./boss";
import { enrollmentTickJob } from "./jobs/enrollment-tick";
import { messageRenderJob } from "./jobs/message-render";
import { messageSendJob } from "./jobs/message-send";
import { mailboxHealthcheckJob } from "./jobs/mailbox-healthcheck";
import { mailboxSyncJob } from "./jobs/mailbox-sync";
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
 * Six of §5's jobs are registered: `enrollment.tick`, `message.render`,
 * `message.send`, `mailbox.healthcheck`, `mailbox.sync` and `reply.classify`.
 * The rest arrive with the phases that need them, and a queue registered here
 * with no producer would be a worker that looks busier than it is.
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

async function main(): Promise<void> {
  const env = serverEnv();

  // Fail here, loudly, rather than inside the first job: a worker that starts
  // without a database is a process that looks healthy and does nothing.
  await pingDatabase();

  const boss = createBoss("worker");

  boss.on("error", (error: unknown) => {
    logger.error("queue error", errorFields(error));
  });

  await boss.start();
  await ensureQueues(boss);

  await registerJob(boss, enrollmentTickJob);
  await registerJob(boss, messageRenderJob);
  await registerJob(boss, messageSendJob);
  await registerJob(boss, mailboxHealthcheckJob);
  await registerJob(boss, mailboxSyncJob);
  await registerJob(boss, replyClassifyJob);

  // Idempotent: pg-boss upserts the schedule by queue name, so a redeploy
  // replaces it rather than accumulating duplicates.
  await boss.schedule(QUEUES.mailboxHealthcheck, HEALTHCHECK_CRON, {}, { tz: "UTC" });
  await boss.schedule(QUEUES.mailboxSync, MAILBOX_SYNC_CRON, {}, { tz: "UTC" });
  // UTC rather than the workspace's zone: the tick itself is zone-agnostic, and
  // every window decision inside it is evaluated in the lead's or the mailbox's
  // timezone. A cron in local time would only add a second place to be wrong.
  await boss.schedule(QUEUES.enrollmentTick, ENROLLMENT_TICK_CRON, {}, { tz: "UTC" });

  logger.info("worker started", {
    concurrency: env.WORKER_CONCURRENCY,
    queues: [
      QUEUES.enrollmentTick,
      QUEUES.messageRender,
      QUEUES.messageSend,
      QUEUES.mailboxHealthcheck,
      QUEUES.mailboxSync,
      QUEUES.replyClassify,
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
        logger.error("shutdown failed", errorFields(cause));
        process.exit(1);
      }
    })();
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  process.on("unhandledRejection", (reason) => {
    // Logged rather than swallowed, and not fatal: one rejected promise in a
    // job must not take down a process that is mid-send for another workspace.
    logger.error("unhandled rejection", errorFields(reason));
  });
}

main().catch((cause: unknown) => {
  logger.fatal("worker failed to start", errorFields(cause));
  process.exit(1);
});
