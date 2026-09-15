import type { ComponentStatus } from "./health";

/**
 * Turning a heartbeat timestamp into an answer to "is the worker alive".
 *
 * Pure, and in its own module, so the rule can be tested without a database and
 * so both `/api/health` and anything else that wants to ask (a status screen, a
 * script, a future alert) share one definition of stale.
 *
 * ## Why this check had to exist
 *
 * `/api/health` reported `queue: up` while the Fly worker had been dead for a
 * month. That was not a lie — `pingQueue` asks whether the *app* can reach
 * pg-boss, and it could — but it read as reassurance, and nothing anywhere
 * asked the question the operator actually cared about: is anything consuming
 * the jobs. Every enrolment sat in `pgboss.job` untouched and the endpoint was
 * green throughout.
 *
 * A component that reports the worker's own heartbeat is the fix. The queue
 * check keeps its narrower meaning; this one carries the claim that matters.
 */

/** How often the worker writes a beat. Mirrors `HEARTBEAT_INTERVAL_MS`. */
const HEARTBEAT_INTERVAL_MS = 30_000;

/**
 * How stale a heartbeat may be before the worker counts as down.
 *
 * Four intervals. Wide enough to absorb a missed write, a slow query, a
 * redeploy's gap between the old machine stopping and the new one starting, and
 * a couple of seconds of clock skew between the app and the worker — none of
 * which is an outage. Narrow enough that the month-long silence this check was
 * built for is caught within two minutes.
 */
export const WORKER_STALE_AFTER_MS = HEARTBEAT_INTERVAL_MS * 4;

/**
 * How stale a heartbeat has to be before it is pruned as a dead instance.
 *
 * A week: long enough that a worker down over a holiday weekend is still
 * visible in the table with its last-seen time, which is exactly the forensic
 * detail that was missing when the Fly worker stopped.
 */
export const HEARTBEAT_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;

export interface WorkerBeat {
  instanceId: string;
  region: string | null;
  beatAt: Date;
}

export interface WorkerHealth {
  status: ComponentStatus;
  detail?: string;
}

/** A duration a person can read at a glance. */
function humanAge(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1_000));
  if (seconds < 90) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

/**
 * The worker component of the health report.
 *
 * `not_configured` for "no worker has ever run" — a fresh deployment before the
 * first `fly deploy`, which is not a fault and must not colour the report. Any
 * heartbeat that exists and has stopped moving is `down`, with its age in the
 * detail, because the age is the whole diagnosis: "last beat 31d ago" says
 * immediately what "worker: down" does not.
 */
export function describeWorker(
  beat: WorkerBeat | null,
  now: Date,
  staleAfterMs: number = WORKER_STALE_AFTER_MS,
): WorkerHealth {
  if (!beat) {
    return {
      status: "not_configured",
      detail: "no worker has ever checked in — nothing is draining the queue",
    };
  }

  const ageMs = now.getTime() - beat.beatAt.getTime();

  if (ageMs > staleAfterMs) {
    const where = beat.region ? ` (${beat.instanceId} in ${beat.region})` : "";
    return {
      status: "down",
      detail: `no worker heartbeat for ${humanAge(ageMs)}${where} — jobs are queued but nothing is running them`,
    };
  }

  // A beat from the future is a clock problem, not a dead worker, and saying so
  // is more useful than silently treating it as fresh.
  if (ageMs < -staleAfterMs) {
    return {
      status: "degraded",
      detail: `the worker's clock is ${humanAge(-ageMs)} ahead of the app's`,
    };
  }

  return { status: "up" };
}
