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

/**
 * TCP keepalive for the job pool.
 *
 * `DatabaseOptions` declares only the subset of `pg` options pg-boss reads
 * itself, but `Db.open` does `new pg.Pool(this.config)` — every other
 * node-postgres pool option is forwarded verbatim. So these are honoured at
 * runtime and merely absent from the published types; the intersection below is
 * what lets TypeScript see that.
 *
 * pg-boss already sets `keepAlive` on its dedicated LISTEN/NOTIFY client, and
 * only there. The pool that actually polls for jobs gets nothing, which is the
 * hole this fills.
 *
 * Observed on 2026-09-16 against Neon: the pooler dropped every connection
 * while the worker was idle, and because `pg` applies no query timeout by
 * default, all five pollers blocked on sockets that were already dead. Nothing
 * drained for eleven minutes — 12:17:27 to 12:28:08 — and the only reason it
 * ever recovered is that the kernel eventually gave up and pg-boss reconnected.
 * Note that `idleTimeoutMillis` does not help here: those connections were not
 * idle from `pg`'s point of view, they were mid-query.
 *
 * Probes start after ten seconds of quiet, so a dead socket now surfaces in
 * well under a minute instead of eleven.
 */
type PoolKeepAlive = {
  keepAlive: boolean;
  keepAliveInitialDelayMillis: number;
};

function options(role: BossRole): ConstructorOptions & PoolKeepAlive {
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
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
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
  ]) {
    await boss.createQueue(name, { deadLetter: QUEUES.deadLetter });
  }
}
