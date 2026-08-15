import { PgBoss, type ConstructorOptions } from "pg-boss";

import { serverEnv } from "@/env";

import { QUEUES } from "./queues";

/**
 * The pg-boss instance — `PLAN.md` §2: "Background jobs: `pg-boss` running in a
 * separate long-lived worker process … pg-boss uses the same Postgres instance,
 * so there is no Redis dependency."
 *
 * Two roles share this module, and the distinction matters:
 *
 *  - **`worker`** owns the queue. It creates the `pgboss` schema, runs
 *    migrations and maintenance, evaluates cron schedules, and works jobs.
 *  - **`producer`** is the Next.js app. It only ever calls `send`, so
 *    maintenance, scheduling and migration are all off. Two processes racing to
 *    migrate the same schema on deploy is a real failure mode, and a serverless
 *    request handler running queue maintenance is simply waste.
 *
 * pg-boss opens its own `pg` pool rather than borrowing the app's postgres.js
 * connection. It ships `pg` as a dependency, the worker is a separate process
 * with its own connection budget anyway, and a custom `IDatabase` adapter would
 * put a hand-written translation layer underneath the queue's transactional
 * guarantees to save one pool.
 */

export type BossRole = "worker" | "producer";

function options(role: BossRole): ConstructorOptions {
  const env = serverEnv();

  return {
    connectionString: env.DATABASE_URL,
    // The worker runs the jobs; the producer only inserts them.
    max: role === "worker" ? Math.max(2, env.WORKER_CONCURRENCY) : 2,
    schema: "pgboss",
    supervise: role === "worker",
    schedule: role === "worker",
    migrate: role === "worker",
    createSchema: role === "worker",
    application_name: `outreach-${role}`,
  };
}

export function createBoss(role: BossRole): PgBoss {
  return new PgBoss(options(role));
}

/**
 * Declares every queue this application uses.
 *
 * pg-boss requires a queue to exist before a job can be sent to it, and
 * creating them is idempotent — so both roles call this at start-up and neither
 * has to care which one got there first.
 */
export async function ensureQueues(boss: PgBoss): Promise<void> {
  // The dead-letter queue is created first: the others reference it by name,
  // and a job cannot be dead-lettered into a queue that does not exist.
  await boss.createQueue(QUEUES.deadLetter);

  for (const name of [
    QUEUES.enrollmentTick,
    QUEUES.messageRender,
    QUEUES.messageSend,
    QUEUES.mailboxHealthcheck,
    // Phase 7's two were missing here. `boss.work` creates a queue implicitly in
    // the worker, which hid it — but the *producer* only ever calls `send`, and
    // `webhook.calcom` is sent from a Next.js route handler. A queue that exists
    // only because a worker happened to start first is not a guarantee.
    QUEUES.mailboxSync,
    QUEUES.replyClassify,
    QUEUES.webhookCalcom,
    QUEUES.calendarPush,
    QUEUES.calendarSync,
    QUEUES.meetingBrief,
    QUEUES.meetingTick,
    // Phase 9's was missing here too, and this one is fatal rather than latent:
    // `src/worker/index.ts` puts `metrics.rollup` on a cron, and `boss.schedule`
    // against a queue that does not exist throws "Queue metrics.rollup not
    // found" — so the worker died during start-up and no job of any kind ran.
    // The producer needs it as well: `/analytics`'s Refresh button sends to this
    // queue from the Next.js app.
    QUEUES.metricsRollup,
    // Sent from a Server Action on /instagram, so the producer needs it to
    // exist even on a deploy where the worker has never started.
    QUEUES.instagramScrape,
    // Same: /instagram's "check the websites" button sends to this, and
    // `src/worker/index.ts` puts it on a cron — and `boss.schedule` against a
    // queue that does not exist throws during start-up rather than at the first
    // job, which is how this file lost `metrics.rollup` once already.
    QUEUES.instagramWebcheck,
    // The batch tick is both cron'd here and sent from a Server Action when the
    // operator presses Start, so — like every queue above it — it has to exist
    // for the producer as well as for the worker.
    QUEUES.instagramBatchTick,
  ]) {
    await boss.createQueue(name, { deadLetter: QUEUES.deadLetter });
  }
}
