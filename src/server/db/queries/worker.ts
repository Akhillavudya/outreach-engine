import "server-only";

import { desc, lt } from "drizzle-orm";

import { db } from "../index";
import { workerHeartbeats } from "../schema";

/**
 * Reads and writes for the worker's proof of life — `worker_heartbeats`.
 *
 * Not workspace-scoped, and it cannot be: a worker serves every tenant and the
 * table holds no tenant data. Same standing as `metrics_rollups`, for the same
 * reason, which is why this file rather than `scopedDb` is the access path.
 *
 * The producer of these rows is `src/worker/heartbeat.ts`; the consumer is
 * `/api/health`. Keeping both sides in one small module means the shape of a
 * heartbeat is decided once.
 */

export interface HeartbeatWrite {
  instanceId: string;
  region: string | null;
  version: string | null;
  /** When the process started. Moves forward on a restart of the same machine. */
  startedAt: Date;
  now: Date;
}

export interface HeartbeatRow {
  instanceId: string;
  region: string | null;
  version: string | null;
  startedAt: Date;
  beatAt: Date;
}

/**
 * Records one beat, upserting on `instanceId`.
 *
 * Upsert rather than insert so the table holds one row per worker rather than
 * one per process lifetime — a machine that restart-loops shows as a single row
 * whose `startedAt` keeps moving, which is a more useful shape than a thousand
 * rows nobody prunes.
 */
export async function recordHeartbeat(beat: HeartbeatWrite): Promise<void> {
  await db
    .insert(workerHeartbeats)
    .values({
      instanceId: beat.instanceId,
      region: beat.region,
      version: beat.version,
      startedAt: beat.startedAt,
      beatAt: beat.now,
    })
    .onConflictDoUpdate({
      target: workerHeartbeats.instanceId,
      set: {
        beatAt: beat.now,
        startedAt: beat.startedAt,
        region: beat.region,
        version: beat.version,
        updatedAt: beat.now,
      },
    });
}

/**
 * The most recent beat from any worker, or `null` when none has ever run.
 *
 * "Any" is deliberate. `fly.toml` runs exactly one worker, but the question the
 * probe asks is "is *something* draining the queue", and answering it from the
 * freshest row keeps that true if a second machine is ever added.
 */
export async function latestHeartbeat(): Promise<HeartbeatRow | null> {
  const [row] = await db
    .select({
      instanceId: workerHeartbeats.instanceId,
      region: workerHeartbeats.region,
      version: workerHeartbeats.version,
      startedAt: workerHeartbeats.startedAt,
      beatAt: workerHeartbeats.beatAt,
    })
    .from(workerHeartbeats)
    .orderBy(desc(workerHeartbeats.beatAt))
    .limit(1);

  return row ?? null;
}

/**
 * Forgets instances that have not beaten in a long time.
 *
 * Fly machine ids are stable, so in practice this table stays at one row. The
 * sweep exists for the case that is not in practice: a machine replaced, a
 * region moved, a developer's laptop. Called once at worker start rather than
 * on a timer — there is nothing urgent about it, and an unbounded table of
 * tombstones would eventually make `latestHeartbeat` misleading to read by eye.
 */
export async function pruneStaleHeartbeats(before: Date): Promise<void> {
  await db.delete(workerHeartbeats).where(lt(workerHeartbeats.beatAt, before));
}
