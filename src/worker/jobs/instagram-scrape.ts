import { scopedDb } from "@/server/db/scoped";
import { nextGapMs, placeQueryFor } from "@/server/instagram/batch";
import { saveProspects } from "@/server/instagram/repository";
import { searchParamsSchema, sourceQueryFor } from "@/server/instagram/search";

import { runScrape } from "../instagram/scrape";
import { QUEUES, instagramScrapePayload } from "../queues";
import { defineJob, type JobContext } from "./define";
import { recordBatchRunFinished } from "./instagram-batch-tick";

/**
 * `instagram.scrape` — one press of "Find prospects" on `/instagram`.
 *
 * The only job in this worker that drives a browser, and the reason it is a job
 * rather than a Server Action: the page runs on Vercel, whose functions have no
 * Chromium and cannot install one, while this process runs on a machine that
 * does. The button enqueues; this does the work; the run row is how the page
 * finds out what happened.
 *
 * ## Concurrency is 1
 *
 * A browser is not a database connection. Two concurrent scrapes would put two
 * Chromium instances on the operator's own laptop — the machine they are also
 * using — and would double the request rate at the search engine, which is the
 * thing most likely to turn a working scrape into a CAPTCHA. Runs queue up
 * instead, and the UI says so.
 *
 * ## Safe to run twice
 *
 * §0 rule 7. Two guards, at different layers: a run already in a terminal state
 * is skipped outright, and {@link saveProspects} is itself idempotent — an
 * account already stored is never duplicated and never reset, so even a
 * redelivery that gets past the first guard costs some requests and changes
 * nothing else.
 *
 * ## Partial results are kept
 *
 * Each page is saved as it is read, not batched to the end. A run blocked on
 * page four keeps what the first three found — which is the difference between
 * a wasted five minutes and a slightly short list.
 */
export const instagramScrapeJob = defineJob({
  queue: QUEUES.instagramScrape,
  schema: instagramScrapePayload,
  concurrency: 1,

  async handle({ workspaceId, runId }, { log, boss }) {
    const data = scopedDb(workspaceId);
    const run = await data.instagramScrapeRuns.findById(runId);

    if (!run) {
      // The workspace was deleted, or the row was. Not retryable and not an
      // error worth five attempts.
      log.warn("scrape run no longer exists", { runId });
      return;
    }

    if (run.status === "done" || run.status === "blocked" || run.status === "failed") {
      log.info("scrape run already finished", { runId, status: run.status });
      return;
    }

    // Re-validated rather than trusted: these columns were written by an older
    // deploy's Server Action as far as this process knows, and `engine` and
    // `style` index into objects whose keys have changed before.
    // A batch run searches a phrase in a part of town; a hand-started one
    // searches whatever was typed. `category` is the board's grouping label and
    // is not always a good search term — "Flooring, drywall & other trades" is a
    // heading, not a query — so the term wins wherever there is one.
    const parsed = searchParamsSchema.safeParse({
      category: run.searchTerm ?? run.category,
      place: placeQueryFor(run.locality, run.place),
      engine: run.engine,
      style: run.style,
      pages: run.pages,
      region: run.region,
    });

    if (!parsed.success) {
      const reason = parsed.error.issues[0]?.message ?? "Unrecognised search settings.";
      await data.instagramScrapeRuns.update(
        runId,
        { status: "failed", error: reason, finishedAt: new Date() },
        "instagramScrapeRun.failed",
      );
      log.error("scrape run has invalid settings", { runId, reason });
      return;
    }

    const params = parsed.data;

    await data.instagramScrapeRuns.update(
      runId,
      {
        status: "running",
        startedAt: new Date(),
        // Cleared so a retry after a crash does not keep showing the previous
        // attempt's error next to a run that is currently working.
        error: null,
      },
      "instagramScrapeRun.started",
    );

    const totals = { profilesSeen: 0, newProspects: 0, enrichedProspects: 0 };

    try {
      const result = await runScrape(
        params,
        async (pageNumber, prospects) => {
          const outcome = await saveProspects(data, prospects, {
            // The row's own columns, not the parsed search params: what goes on
            // a prospect is the board's grouping label and the city, while what
            // went to the search engine was the phrase and "Venice, Los
            // Angeles". Using `params` here would put a neighbourhood in the
            // column the board tabs by.
            category: run.category,
            searchTerm: run.searchTerm,
            place: run.place,
            locality: run.locality,
            sourceQuery: sourceQueryFor(params, pageNumber),
          });

          totals.profilesSeen += prospects.length;
          totals.newProspects += outcome.created;
          totals.enrichedProspects += outcome.enriched;

          // Written per page so the page being watched actually moves.
          await data.instagramScrapeRuns.update(
            runId,
            { ...totals, pagesDone: pageNumber },
            "instagramScrapeRun.progress",
          );

          log.info("scrape page saved", {
            runId,
            page: pageNumber,
            profiles: prospects.length,
            created: outcome.created,
            enriched: outcome.enriched,
          });
        },
        // Always headless: nothing is watching this process, and a window that
        // steals focus on the operator's desktop every time a job runs is a
        // worse experience than no window at all.
        { headless: true },
      );

      await data.instagramScrapeRuns.update(
        runId,
        {
          status: result.stop === "blocked" ? "blocked" : "done",
          pagesDone: result.pagesDone,
          ...totals,
          error: result.stop === "blocked" ? blockedMessage(params.engine) : null,
          finishedAt: new Date(),
        },
        `instagramScrapeRun.${result.stop === "blocked" ? "blocked" : "done"}`,
      );

      log.info("scrape run finished", { runId, stop: result.stop, ...totals });

      // Folded into the batch before anything else, because the batch's
      // `lastRunAt` is the clock the tick paces from — and a tick that fires
      // before this lands would start the next search immediately.
      if (run.batchId) {
        await recordBatchRunFinished(data, run.batchId, {
          profilesSeen: totals.profilesSeen,
          newProspects: totals.newProspects,
          blocked: result.stop === "blocked",
        });
        await nudgeBatch(boss, run.batchId, log);
      }

      // Hand the new rows straight to the prober rather than leaving them for
      // the next cron. The operator is looking at the page this run just filled,
      // and the web column is the one they came for.
      //
      // Deliberately not awaited into the run's own success: the scrape has
      // already committed everything it found, and a queue that refuses this
      // send must not turn a completed scrape into a failed one. The cron picks
      // the same rows up within ten minutes regardless.
      if (totals.newProspects > 0) {
        try {
          await boss.send(
            QUEUES.instagramWebcheck,
            { limit: 200 },
            { singletonKey: QUEUES.instagramWebcheck },
          );
        } catch (cause) {
          log.warn("could not queue a website check after the scrape", { cause });
        }
      }
    } catch (cause) {
      // Recorded on the row before rethrowing, so the operator sees a reason on
      // the page rather than a run that stopped moving. Rethrown so pg-boss
      // still applies its retry policy and the failure reaches Sentry.
      await data.instagramScrapeRuns.update(
        runId,
        {
          status: "failed",
          ...totals,
          error: messageFor(cause),
          finishedAt: new Date(),
        },
        "instagramScrapeRun.failed",
      );

      // A failed search still counts as finished for the batch. Not counting it
      // would leave the progress bar short by one for ever and, worse, leave
      // `lastRunAt` stale — so the tick would start the next search with no
      // pacing gap at all, immediately after the one that just failed.
      if (run.batchId) {
        await recordBatchRunFinished(data, run.batchId, {
          profilesSeen: totals.profilesSeen,
          newProspects: totals.newProspects,
          // A crash is not a challenge. Counting it as one would trip the
          // circuit breaker for a missing Chromium, and the cooldown would do
          // nothing about that.
          blocked: false,
        });
        await nudgeBatch(boss, run.batchId, log);
      }

      throw cause;
    }
  },
});

/**
 * Wakes the batch tick when the pacing gap is up, rather than at the next cron.
 *
 * Without this the batch would still work — the cron sweeps every minute — but
 * the effective gap between searches would be "the pacing gap, rounded up to the
 * next whole minute", which on a seven-hundred-search batch is several wasted
 * hours. The cron remains the safety net for the case this send does not
 * happen: a killed worker, a full queue, a laptop closed mid-scrape.
 *
 * Deliberately not allowed to fail the run. The searching is done and committed;
 * a batch that has to wait for the cron is a slower batch, not a broken one.
 */
async function nudgeBatch(
  boss: JobContext["boss"],
  batchId: string,
  log: JobContext["log"],
): Promise<void> {
  try {
    await boss.send(
      QUEUES.instagramBatchTick,
      { batchId },
      {
        startAfter: Math.ceil(nextGapMs() / 1_000),
        singletonKey: `instagram.batch.tick:${batchId}`,
      },
    );
  } catch (cause) {
    log.warn("could not schedule the next search in the batch", { batchId, cause });
  }
}

/** What to tell the operator when an engine serves a challenge. */
function blockedMessage(engine: string): string {
  return engine === "google"
    ? "Google served a CAPTCHA. It blocks automated browsers at the network level, " +
        "which no setting here can get past — use DuckDuckGo instead."
    : "DuckDuckGo served a CAPTCHA. Wait a few minutes and try again, or ask for fewer pages.";
}

/**
 * A failure the operator can act on, where the cause allows one.
 *
 * A missing browser is by far the most likely failure on a fresh machine, and
 * "Executable doesn't exist at …" is a stack trace's way of saying "run one
 * command". It is worth translating; everything else is passed through.
 */
function messageFor(cause: unknown): string {
  const raw = cause instanceof Error ? cause.message : String(cause);

  if (/executable doesn't exist|browserType\.launch/i.test(raw)) {
    return "Chromium is not installed for Playwright on the worker machine. Run `npx playwright install chromium` there, then try again.";
  }

  return raw.slice(0, 1_000);
}
