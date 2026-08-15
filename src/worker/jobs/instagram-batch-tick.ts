import { and, asc, eq, inArray } from "drizzle-orm";

import { liveBatches } from "@/server/db/queries/instagram";
import { scopedDb, type ScopedDb } from "@/server/db/scoped";
import {
  BATCH_BLOCK_COOLDOWN_MS,
  BATCH_BLOCK_LIMIT,
  nextGapMs,
} from "@/server/instagram/batch";
import type { InstagramScrapeBatch } from "@/server/instagram/repository";

import { QUEUES, instagramBatchTickPayload } from "../queues";
import { defineJob, type JobContext } from "./define";

/**
 * `instagram.batch.tick` — moves every live batch forward by at most one search.
 *
 * ## Why a tick and not a loop
 *
 * A batch is seven hundred browser searches across a night. The obvious
 * implementation is one job that walks the list, and it is wrong in a way that
 * only shows up at 4am: the operator's laptop sleeps, the worker is restarted by
 * a deploy, pg-boss expires a job that has been running for eight hours — and in
 * every one of those cases a loop loses the night with no record of how far it
 * got. So the plan lives in `instagram_scrape_runs`, this job asks one small
 * question, and the answer is derived from the table every time. Missing a tick
 * costs a minute. Missing it a hundred times costs a hundred minutes, and the
 * batch still finishes.
 *
 * ## What it actually does
 *
 * Exactly one thing per batch: if nothing from that batch is currently in the
 * queue, and enough time has passed since the last search finished, promote the
 * next `pending` run to `queued` and enqueue it. That is all. The scrape job
 * does the work and calls {@link recordBatchRunFinished}, which is what advances
 * the counters and sets the clock this tick reads.
 *
 * ## Pacing, and why it is the point
 *
 * The gap between searches is jittered and generous
 * (`BATCH_GAP_MIN_MS`–`BATCH_GAP_MAX_MS`). It is the single most effective
 * defence against being challenged, and it is the reason a batch takes a night
 * rather than an hour. Anything faster is a batch that gets a CAPTCHA at 2am and
 * delivers nothing.
 */
export const instagramBatchTickJob = defineJob({
  queue: QUEUES.instagramBatchTick,
  schema: instagramBatchTickPayload,
  concurrency: 1,

  async handle({ batchId }, { log, boss }) {
    const batches = await liveBatches();
    const wanted = batchId ? batches.filter((batch) => batch.id === batchId) : batches;

    for (const live of wanted) {
      const data = scopedDb(live.workspaceId);
      const batch = await data.instagramScrapeBatches.findById(live.id);
      if (!batch) continue;

      try {
        await advance(data, batch, boss, log);
      } catch (cause) {
        // One workspace's batch must not stop the tick for another's. The next
        // pass retries it from the table, which is the same state it was in.
        log.error("could not advance batch", { batchId: batch.id, cause });
      }
    }
  },
});

/** One batch, one decision. */
async function advance(
  data: ScopedDb,
  batch: InstagramScrapeBatch,
  boss: JobContext["boss"],
  log: JobContext["log"],
): Promise<void> {
  // Something from this batch is already in flight. The scrape job's own
  // concurrency of 1 would serialise a second one anyway, but starting it would
  // discard the pacing gap that is the whole reason this job exists.
  const inFlight = await data.instagramScrapeRuns.findFirst({
    where: (t) => and(eq(t.batchId, batch.id), inArray(t.status, ["queued", "running"])),
  });
  if (inFlight) return;

  // A batch that blocked itself waits out its cooldown before trying again.
  if (batch.status === "blocked") {
    const since = batch.lastRunAt?.getTime() ?? 0;
    if (Date.now() - since < BATCH_BLOCK_COOLDOWN_MS) return;
    await data.instagramScrapeBatches.update(
      batch.id,
      { status: "running", note: null },
      "instagramScrapeBatch.resume",
    );
  }

  const next = await data.instagramScrapeRuns.findFirst({
    where: (t) => and(eq(t.batchId, batch.id), eq(t.status, "pending")),
    orderBy: (t) => [asc(t.position)],
  });

  if (!next) {
    await data.instagramScrapeBatches.update(
      batch.id,
      { status: "done", finishedAt: new Date(), note: null },
      "instagramScrapeBatch.done",
    );
    log.info("batch finished", {
      batchId: batch.id,
      searches: batch.totalRuns,
      newProspects: batch.newProspects,
    });
    return;
  }

  // The pacing gap, measured from when the last search *finished* rather than
  // when it started — a slow search has already put distance between itself and
  // the next one, and should not also be made to wait the full gap.
  if (batch.lastRunAt) {
    const waited = Date.now() - batch.lastRunAt.getTime();
    // Re-rolled on every tick rather than stored, so the wait is genuinely
    // variable instead of one random number applied uniformly.
    if (waited < nextGapMs()) return;
  }

  await data.instagramScrapeRuns.update(
    next.id,
    { status: "queued" },
    "instagramScrapeRun.queue",
  );

  try {
    await boss.send(
      QUEUES.instagramScrape,
      { workspaceId: data.workspaceId, runId: next.id },
      { singletonKey: `instagram.scrape:${next.id}`, retryLimit: 1, expireInSeconds: 1_800 },
    );
  } catch (cause) {
    // Put it back rather than leaving a row marked `queued` that no job will
    // ever pick up — which would wedge this batch permanently, since the
    // in-flight check above would find it on every future tick.
    await data.instagramScrapeRuns.update(
      next.id,
      { status: "pending" },
      "instagramScrapeRun.requeue",
    );
    throw cause;
  }

  log.info("batch search started", {
    batchId: batch.id,
    position: next.position,
    term: next.searchTerm,
    locality: next.locality,
  });
}

export interface BatchRunOutcome {
  profilesSeen: number;
  newProspects: number;
  /** Whether the engine challenged this search. */
  blocked: boolean;
}

/**
 * Folds one finished search into its batch.
 *
 * Called by the scrape job rather than by the tick, because the tick is not
 * watching when a search ends — it wakes up a minute later and needs the answer
 * already recorded. This is what sets `lastRunAt`, which is the clock the pacing
 * gap is measured against.
 *
 * ## The circuit breaker
 *
 * Consecutive blocks are counted here and reset by any search that completes.
 * At {@link BATCH_BLOCK_LIMIT} in a row the batch stops trying for
 * {@link BATCH_BLOCK_COOLDOWN_MS}, and a batch that trips the breaker twice is
 * paused for the operator instead of retried a third time. The distinction
 * matters: one CAPTCHA is a query that tripped a filter, five in a row is this
 * IP being challenged, and ten is a decision that will not change tonight.
 */
export async function recordBatchRunFinished(
  data: ScopedDb,
  batchId: string,
  outcome: BatchRunOutcome,
): Promise<void> {
  const batch = await data.instagramScrapeBatches.findById(batchId);
  if (!batch) return;

  const consecutiveBlocks = outcome.blocked ? batch.consecutiveBlocks + 1 : 0;
  const finishedRuns = batch.finishedRuns + 1;

  // A batch the operator paused or stopped mid-search keeps that decision. The
  // search still finished and its numbers still count, but it must not be
  // dragged back to `running` by its own last result.
  const held = batch.status === "paused" || batch.status === "stopped";
  const tripped = consecutiveBlocks >= BATCH_BLOCK_LIMIT;
  // Twice over the limit means the cooldown already came and went and the
  // engine is still saying no. Stop guessing and hand it to a person.
  const givenUp = consecutiveBlocks >= BATCH_BLOCK_LIMIT * 2;

  await data.instagramScrapeBatches.update(
    batchId,
    {
      finishedRuns,
      profilesSeen: batch.profilesSeen + outcome.profilesSeen,
      newProspects: batch.newProspects + outcome.newProspects,
      consecutiveBlocks,
      lastRunAt: new Date(),
      ...(held
        ? {}
        : givenUp
          ? {
              status: "paused" as const,
              note: `${consecutiveBlocks} searches in a row were challenged, so the batch stopped on its own. Resume it in a few hours, or from a different network.`,
            }
          : tripped
            ? {
                status: "blocked" as const,
                note: `${consecutiveBlocks} searches in a row were challenged. Waiting ${Math.round(
                  BATCH_BLOCK_COOLDOWN_MS / 60_000,
                )} minutes before trying again.`,
              }
            : { status: "running" as const, note: null }),
    },
    "instagramScrapeBatch.progress",
  );
}
