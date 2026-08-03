import { runEnrollmentTick } from "@/server/campaigns/tick";

import { QUEUES, enrollmentTickPayload } from "../queues";
import { defineJob, SEND_OPTIONS } from "./define";

/**
 * `enrollment.tick` — `PLAN.md` §5, cron every five minutes.
 *
 * Thin, like `message-send.ts`: the scheduling itself lives in
 * `src/server/campaigns/tick.ts`, so the integration test that proves §8 Phase
 * 6's Definition of Done runs the real code path with a simulated clock and no
 * queue in the way.
 *
 * ## Concurrency is 1
 *
 * Two ticks running at once would be safe — `claimEnrollment` serialises them on
 * the row lock — but they would have nothing to do except contend. One pass
 * every five minutes is the whole design, and a cron queue that cannot overlap
 * itself is easier to reason about when reading the log.
 *
 * ## What is enqueued from here
 *
 * A dispatched step becomes a `message.render` job; a revived one — a step
 * skipped for a daily cap or a closed window, now due again — is already
 * rendered and goes straight to `message.send`. Sending the wrong one of those
 * two would either re-run an LLM call for words that already exist, or put an
 * empty message in front of Gmail.
 */
export const enrollmentTickJob = defineJob({
  queue: QUEUES.enrollmentTick,
  schema: enrollmentTickPayload,
  concurrency: 1,

  async handle(_payload, { log, boss }) {
    const result = await runEnrollmentTick({
      async onMessageCreated({ workspaceId, messageId }) {
        await boss.send(
          QUEUES.messageRender,
          { workspaceId, messageId },
          {
            ...SEND_OPTIONS,
            singletonKey: `message.render:${messageId}`,
          },
        );
      },

      async onMessageRevived({ workspaceId, messageId, runAfter }) {
        await boss.send(
          QUEUES.messageSend,
          { workspaceId, messageId },
          {
            ...SEND_OPTIONS,
            startAfter: runAfter,
            singletonKey: `message.send:${messageId}`,
          },
        );
      },
    });

    // Ids and counts only — §8 Phase 10, "no PII".
    log.info("enrollment tick", { ...result });
  },
});
