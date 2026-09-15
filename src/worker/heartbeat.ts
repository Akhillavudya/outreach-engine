import { randomUUID } from "node:crypto";

import {
  latestHeartbeat,
  pruneStaleHeartbeats,
  recordHeartbeat,
} from "@/server/db/queries/worker";
import { HEARTBEAT_RETENTION_MS } from "@/server/worker-health";

import { errorFields, logger } from "./log";

/**
 * The worker's proof of life — the signal `/api/health` was missing.
 *
 * ## Why this exists
 *
 * The worker has no HTTP listener (see `fly.toml` for why that is deliberate),
 * so nothing can probe it from outside. For a month that meant nothing noticed
 * it was dead: `/api/health` reported `queue: up`, which only ever asserted that
 * the *app* could reach pg-boss, and every enrolment sat in `pgboss.job`
 * untouched while the endpoint stayed green.
 *
 * A row this process updates on a timer is the one liveness signal that does not
 * need a port. If the process is gone the timestamp stops moving, and
 * `describeWorker` in `src/server/worker-health.ts` turns that into a `down`
 * component with the age attached.
 *
 * ## Why it is not a pg-boss job
 *
 * A job would prove the queue is being drained — the same thing on a healthy
 * worker, and a strictly weaker thing on a sick one. A worker wedged on a
 * poisoned job, or one whose queue registration failed, would stop beating and
 * be indistinguishable from a worker that had exited. Writing from the process's
 * own timer, outside pg-boss entirely, keeps "the process is running" and "the
 * process is working jobs" separately observable.
 */

/**
 * How often the row is written. Mirrored by `WORKER_STALE_AFTER_MS`, which is
 * four of these.
 *
 * One small `update` per interval: 2,880 writes a day, invisible beside what
 * pg-boss already does polling for work, and frequent enough that the staleness
 * window can be tight without producing false alarms.
 */
export const HEARTBEAT_INTERVAL_MS = 30_000;

/**
 * This process's identity.
 *
 * `FLY_MACHINE_ID` in production, so a beat traces back to the machine that
 * wrote it and a restart-looping instance is recognisable as the same id with a
 * moving `startedAt`. A uuid elsewhere, so two local workers do not overwrite
 * each other's row and pretend between them to be one healthy process.
 */
export function instanceId(): string {
  return process.env.FLY_MACHINE_ID ?? `local-${randomUUID()}`;
}

export interface HeartbeatHandle {
  instanceId: string;
  /** Stops the timer. Safe to call more than once. */
  stop: () => void;
}

/**
 * Writes the heartbeat now, then every {@link HEARTBEAT_INTERVAL_MS} until
 * stopped.
 *
 * The first beat is awaited and allowed to throw. A worker that cannot write one
 * row cannot write a sent message either, and failing loudly at startup beats
 * running invisibly — which is the failure mode this whole module exists to
 * remove. Every later beat is best-effort: a transient database blip must not
 * kill a process that is mid-send.
 */
export async function startHeartbeat(
  options: { intervalMs?: number } = {},
): Promise<HeartbeatHandle> {
  const id = instanceId();
  const startedAt = new Date();
  const intervalMs = options.intervalMs ?? HEARTBEAT_INTERVAL_MS;

  // Read before writing, or this process's own fresh beat is the newest row and
  // the gap it is trying to report disappears.
  const previous = await latestHeartbeat();

  await beat(id, startedAt);

  if (previous) {
    logger.info("previous worker heartbeat", {
      instanceId: previous.instanceId,
      beatAt: previous.beatAt.toISOString(),
      // The number that would have told the operator, a month ago, that nothing
      // was running. Logged on every start so a long gap is on the record.
      goneForMs: Math.max(0, startedAt.getTime() - previous.beatAt.getTime()),
      sameInstance: previous.instanceId === id,
    });
  } else {
    logger.info("no previous worker heartbeat — this is the first run");
  }

  void pruneStaleHeartbeats(new Date(startedAt.getTime() - HEARTBEAT_RETENTION_MS)).catch(
    (cause: unknown) => {
      logger.warn("heartbeat prune failed", errorFields(cause));
    },
  );

  const timer = setInterval(() => {
    void beat(id, startedAt).catch((cause: unknown) => {
      // Warn, not error: one missed beat is a blip, and the staleness window is
      // four intervals wide precisely so it can absorb them.
      logger.warn("heartbeat write failed", { instanceId: id, ...errorFields(cause) });
    });
  }, intervalMs);

  // Deliberately not `unref`ed. pg-boss keeps the event loop alive anyway, and
  // an unrefed timer would let a worker whose queue had died exit quietly —
  // which is the one moment a heartbeat is most worth having.
  return {
    instanceId: id,
    stop: () => {
      clearInterval(timer);
    },
  };
}

async function beat(id: string, startedAt: Date): Promise<void> {
  await recordHeartbeat({
    instanceId: id,
    region: process.env.FLY_REGION ?? null,
    version: process.env.npm_package_version ?? null,
    startedAt,
    now: new Date(),
  });
}
