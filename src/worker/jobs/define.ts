import type { PgBoss, SendOptions } from "pg-boss";
import type { z } from "zod";

import { errorFields, logger, type Logger } from "../log";
import { RETRY_POLICY, type QueueName } from "../queues";

/**
 * The shape every job in `src/worker/jobs/` has — `PLAN.md` §5: "All registered
 * in `src/worker/jobs/`, one file per job, each exporting a Zod-validated
 * payload schema and a handler."
 *
 * What this wrapper guarantees, so no individual handler has to:
 *
 *  - the payload is parsed before the handler sees it, and a payload that fails
 *    to parse is dead-lettered immediately rather than retried five times —
 *    malformed input will be exactly as malformed in ten minutes;
 *  - every job gets a child logger carrying its queue and job id, so one line
 *    of output identifies the run it came from;
 *  - the retry policy is §5's, in one place, not copied per job.
 */

export interface JobContext {
  jobId: string;
  log: Logger;
  boss: PgBoss;
}

export interface JobDefinition<T> {
  queue: QueueName;
  schema: z.ZodType<T>;
  /**
   * How many of this job may run at once in this process.
   *
   * `message.send` sets 1 deliberately — see its own file. Anything that talks
   * to a per-mailbox rate limit wants serial execution more than it wants
   * throughput.
   */
  concurrency: number;
  handle(payload: T, context: JobContext): Promise<void>;
}

export function defineJob<T>(definition: JobDefinition<T>): JobDefinition<T> {
  return definition;
}

/**
 * Registers a job's handler with pg-boss.
 *
 * `batchSize: 1` throughout: these handlers each do one externally-visible
 * thing, and a batch that throws halfway leaves the rest of its jobs failed
 * without having run.
 */
export async function registerJob<T>(
  boss: PgBoss,
  definition: JobDefinition<T>,
): Promise<void> {
  await boss.work<unknown>(
    definition.queue,
    {
      batchSize: 1,
      // Separate pollers rather than a larger batch: one job per handler call
      // keeps the failure of one from settling the others.
      localConcurrency: Math.max(1, definition.concurrency),
      pollingIntervalSeconds: 2,
    },
    async ([job]: { id: string; data: unknown }[]) => {
      if (!job) return;

      const log = logger.child({ queue: definition.queue, jobId: job.id });
      const parsed = definition.schema.safeParse(job.data);

      if (!parsed.success) {
        // Not retryable, and retrying would only delay the operator finding out.
        //
        // `log.error` is also the Sentry alert now — Phase 10 moved that into
        // the logger so there is no way to report a failure to one and forget
        // the other. This is the case that most needed it: a dead-lettered job
        // is deleted immediately below, so without an alert the only trace is a
        // line in a log nobody is reading and a follow-up that never happens.
        log.error("job payload failed validation", {
          cause: parsed.error,
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
          deadLettered: true,
        });
        await boss.deleteJob(definition.queue, job.id);
        return;
      }

      const startedAt = Date.now();
      try {
        await definition.handle(parsed.data, { jobId: job.id, log, boss });
        log.debug("job completed", { ms: Date.now() - startedAt });
      } catch (cause) {
        // Rethrown so pg-boss records the failure and applies the retry policy.
        // Logged here because the queue only keeps the serialised error.
        log.error("job failed", {
          ms: Date.now() - startedAt,
          cause,
          ...errorFields(cause),
        });
        throw cause;
      }
    },
  );
}

/** §5's retry policy, applied when a job is sent rather than when it is worked. */
export const SEND_OPTIONS: SendOptions = {
  ...RETRY_POLICY,
  // A send that has been running for ten minutes is wedged, not slow.
  expireInSeconds: 600,
};
