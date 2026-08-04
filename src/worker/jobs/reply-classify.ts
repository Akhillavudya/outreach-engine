import { scopedDb, SYSTEM_ACTOR } from "@/server/db/scoped";
import { ClassificationError, classifyReply } from "@/server/inbox/classify";

import { errorFields } from "../log";
import { QUEUES, replyClassifyPayload } from "../queues";
import { defineJob } from "./define";

/**
 * `reply.classify` — `PLAN.md` §5: "Claude classifies intent + confidence.
 * Update lead stage, stop enrolments if `stopOnReply`, create a follow-up task
 * for the operator."
 *
 * ## Concurrency is 2, for the reason `message.render` gives
 *
 * This calls a rate-limited LLM tier (`docs/FREE_TIER.md`). Five at once
 * against a free-tier quota produces 429s, which become retries, which produce
 * more 429s. Two keeps a morning's replies moving and leaves the ceiling as the
 * provider's rather than ours.
 *
 * ## What is retried
 *
 * A reply whose classification cannot be parsed after the repair attempt has
 * already had its tokens logged and its failure recorded; four more attempts
 * would spend four more times as much to get the same answer, and the reply is
 * still visible on `/inbox` as unclassified for the operator to label by hand.
 * So `unparseable` is swallowed. A missing reply is likewise terminal — the
 * lead was purged between the sync and this job.
 *
 * Everything else — the provider being unreachable, the database being down —
 * throws and gets §5's five attempts, because those do get better with time.
 */
export const replyClassifyJob = defineJob({
  queue: QUEUES.replyClassify,
  schema: replyClassifyPayload,
  concurrency: 2,

  async handle(payload, { log }) {
    const data = scopedDb(payload.workspaceId, SYSTEM_ACTOR);
    const fields = { workspaceId: payload.workspaceId, replyId: payload.replyId };

    try {
      const result = await classifyReply(data, payload.replyId);

      if (result.kind === "already_classified") {
        log.debug("reply already classified", fields);
        return;
      }

      log.info("reply classified", {
        ...fields,
        intent: result.classification.intent,
        confidence: result.classification.confidence,
        effect: result.applied.effect,
        enrollmentsStopped: result.applied.enrollmentsStopped,
        costUsd: result.usage.costUsd,
        repaired: result.repaired,
      });
    } catch (cause) {
      if (cause instanceof ClassificationError && cause.kind !== "prompt_not_found") {
        log.warn("reply could not be classified", { ...fields, ...errorFields(cause) });
        return;
      }
      // A missing `reply.classify` prompt is a deployment mistake, not a bad
      // reply. Retried and eventually dead-lettered so it is noticed.
      throw cause;
    }
  },
});
