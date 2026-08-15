import { claimUncheckedWebsites } from "@/server/db/queries/instagram";
import { scopedDb } from "@/server/db/scoped";
import { checkWebsite } from "@/server/instagram/website";

import { QUEUES, instagramWebcheckPayload } from "../queues";
import { defineJob } from "./define";

/**
 * `instagram.webcheck` — fills the board's WEB column.
 *
 * Answers one question per prospect: does the link in their bio still go
 * anywhere? That is the highest-value fact this application can hold about an
 * Instagram prospect, because "you have no website" and "your website has been
 * down since March" are the two openings that do not sound like a mail merge.
 *
 * ## Why a job and not a Server Action
 *
 * Two hundred businesses on a page is two hundred requests to two hundred
 * unrelated hosts, a good number of which will hang for the full timeout. That
 * is not something a page render can wait for and not something a Vercel
 * function's execution budget would survive. The status is stored on the row and
 * the column shows what was last true.
 *
 * ## Why it runs on a cron and not once per scrape
 *
 * A scrape happens once; this is a standing question. The rows worth re-probing
 * are the ones checked longest ago, because a domain that lapses next month
 * turns a `live` row into the best prospect on the board — and nothing else in
 * the system would ever notice.
 *
 * ## Concurrency
 *
 * `PROBE_CONCURRENCY` requests in flight, and the queue's own concurrency is 1
 * so two passes cannot overlap. These are requests to hundreds of *distinct*
 * hosts rather than a burst at one, so the politeness constraint is about the
 * operator's own laptop and connection rather than about any prospect's server.
 * Eight is enough to get through a batch in a couple of minutes and low enough
 * that nothing else on the machine notices.
 *
 * ## Safe to run twice
 *
 * §0 rule 7. A redelivery re-probes rows that were just probed, which costs some
 * requests and writes the same answer — the job has no state beyond the columns
 * it sets, and setting them again is a no-op.
 */

/** How many probes are in flight at once. */
const PROBE_CONCURRENCY = 8;

/**
 * How long a check stays good for.
 *
 * Fourteen days. A website's status is not volatile — domains lapse on a
 * renewal cycle, not hourly — and re-probing the whole list more often would
 * spend the operator's bandwidth to learn nothing. It also means a list of a few
 * thousand settles into a trickle rather than a repeated sweep.
 */
export const WEBCHECK_TTL_MS = 14 * 24 * 60 * 60 * 1_000;

export const instagramWebcheckJob = defineJob({
  queue: QUEUES.instagramWebcheck,
  schema: instagramWebcheckPayload,
  concurrency: 1,

  async handle({ limit }, { log }) {
    const staleBefore = new Date(Date.now() - WEBCHECK_TTL_MS);
    const due = await claimUncheckedWebsites(staleBefore, limit);

    if (due.length === 0) {
      log.info("no websites due for a check");
      return;
    }

    log.info("checking websites", { count: due.length });

    const tallies = { live: 0, dead: 0, parked: 0, none: 0 };
    let index = 0;

    /**
     * One worker pulling from a shared cursor, rather than slicing the batch
     * into equal chunks up front. Probe durations vary by two orders of
     * magnitude — a cached 200 against a host that times out — so fixed chunks
     * would leave seven workers idle while the eighth waited out its timeouts.
     */
    async function drain(): Promise<void> {
      for (;;) {
        const row = due[index++];
        if (!row) return;

        const result = await checkWebsite(row.websiteUrl);

        // Scoped per row: the claim query crosses workspaces deliberately, and
        // this is where that ends. Every write goes through the workspace the
        // row actually belongs to, so §0 rule 9 holds inside the job.
        const data = scopedDb(row.workspaceId);
        await data.instagramProspects.update(
          row.id,
          {
            webStatus: result.status,
            webStatusCode: result.statusCode,
            webCheckedAt: new Date(),
          },
          "instagramProspect.webcheck",
        );

        if (result.status in tallies) {
          tallies[result.status as keyof typeof tallies] += 1;
        }
      }
    }

    // Failures are contained per row rather than per batch: one host that
    // behaves badly enough to defeat `checkWebsite`'s own catch must not throw
    // away the other 199 probes this pass already paid for.
    const results = await Promise.allSettled(
      Array.from({ length: Math.min(PROBE_CONCURRENCY, due.length) }, () => drain()),
    );

    for (const outcome of results) {
      if (outcome.status === "rejected") {
        log.error("a webcheck worker stopped early", { cause: outcome.reason });
      }
    }

    log.info("websites checked", { checked: due.length, ...tallies });
  },
});
