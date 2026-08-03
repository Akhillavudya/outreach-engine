import type { PgBoss } from "pg-boss";

import { serverEnv } from "@/env";
import { closeDatabase, pingDatabase } from "@/server/db";

import { createBoss, ensureQueues } from "./boss";
import { messageSendJob } from "./jobs/message-send";
import { mailboxHealthcheckJob } from "./jobs/mailbox-healthcheck";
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
 * Phase 5 registers two of §5's jobs: `message.send` and `mailbox.healthcheck`.
 * The rest arrive with the phases that need them — `enrollment.tick` and
 * `message.render` in Phase 6, `mailbox.sync` and `reply.classify` in Phase 7 —
 * and a queue registered here with no producer would be a worker that looks
 * busier than it is.
 */

/** §5's cron for `mailbox.healthcheck`. */
const HEALTHCHECK_CRON = "0 * * * *";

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

  await registerJob(boss, messageSendJob);
  await registerJob(boss, mailboxHealthcheckJob);

  // Idempotent: pg-boss upserts the schedule by queue name, so a redeploy
  // replaces it rather than accumulating duplicates.
  await boss.schedule(QUEUES.mailboxHealthcheck, HEALTHCHECK_CRON, {}, { tz: "UTC" });

  logger.info("worker started", {
    concurrency: env.WORKER_CONCURRENCY,
    queues: [QUEUES.messageSend, QUEUES.mailboxHealthcheck],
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
