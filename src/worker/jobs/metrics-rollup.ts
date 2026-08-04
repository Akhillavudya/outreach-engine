import { refreshMessageFacts } from "@/server/db/queries/rollup";

import { QUEUES, metricsRollupPayload } from "../queues";
import { defineJob } from "./define";

/**
 * `metrics.rollup` — §5: "Refresh materialised views for analytics."
 *
 * Rebuilds `mv_message_facts`, which every step-level, campaign-level and
 * cohort number on `/analytics` is read from (`DECISIONS.md` D44).
 *
 * ## Concurrency is 1
 *
 * Not a tuning choice. Two `REFRESH … CONCURRENTLY` statements against the same
 * view serialise on a lock inside Postgres regardless, so a second worker would
 * do nothing but hold a connection open waiting for the first. The queue's
 * singleton key already collapses duplicate *sends*; this collapses duplicate
 * *runs* in a process that has both the cron and an operator's button pointed
 * at it.
 *
 * ## Idempotent by construction
 *
 * §0 rule 7 asks every job to survive running twice. This one is derived
 * entirely from other tables — a second run recomputes the identical rows — so
 * it needs no idempotency key. Nothing it writes can be duplicated.
 *
 * ## Failure is loud but harmless
 *
 * A failed refresh leaves the previous contents in place, so the page keeps
 * showing the last good rollup with an honest "as of" timestamp rather than
 * emptying itself. §5's five attempts then apply.
 */
export const metricsRollupJob = defineJob({
  queue: QUEUES.metricsRollup,
  schema: metricsRollupPayload,
  concurrency: 1,

  async handle(_payload, { log }) {
    const result = await refreshMessageFacts();

    // Logged at info rather than debug because this is the number Phase 9's
    // Definition of Done is written against — "rollup completes in under 30
    // seconds on 100k messages" — and a budget nobody can see in production is
    // a budget that quietly stops holding.
    log.info("metrics rollup complete", {
      ms: result.durationMs,
      rows: result.rowCount,
      concurrent: result.concurrent,
    });
  },
});
