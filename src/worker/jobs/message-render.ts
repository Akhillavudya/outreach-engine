import { renderMessage } from "@/server/campaigns/render";
import { scopedDb, SYSTEM_ACTOR } from "@/server/db/scoped";

import { QUEUES, messageRenderPayload } from "../queues";
import { defineJob, SEND_OPTIONS } from "./define";

/**
 * `message.render` — `PLAN.md` §5: "If the step uses AI, call the
 * personalisation service. Render templates. If `campaign.requireApproval`, set
 * status `draft` and create a task. Otherwise emit `message.send`."
 *
 * ## Concurrency is 2, not `WORKER_CONCURRENCY`
 *
 * This job calls a rate-limited LLM tier (`docs/FREE_TIER.md`). Running five of
 * them at once against a free-tier quota produces 429s, which become retries,
 * which produce more 429s. Two is enough to keep a morning's drafts moving and
 * low enough that the ceiling is the provider's, not ours.
 *
 * ## What is retried
 *
 * Every modelled outcome returns rather than throws — rendered, drafted,
 * already rendered, failed. A failed render has already written the reason to
 * the message row and the timeline, and `enrollment.tick` pauses the enrollment
 * when it sees `failed`; retrying a broken template four more times would only
 * delay that. A thrown error means something unmodelled broke, and gets §5's
 * five attempts.
 */
export const messageRenderJob = defineJob({
  queue: QUEUES.messageRender,
  schema: messageRenderPayload,
  concurrency: 2,

  async handle(payload, { log, boss }) {
    const data = scopedDb(payload.workspaceId, SYSTEM_ACTOR);

    const outcome = await renderMessage(data, payload.messageId, {
      async onReadyToSend({ workspaceId, messageId }) {
        await boss.send(
          QUEUES.messageSend,
          { workspaceId, messageId },
          { ...SEND_OPTIONS, singletonKey: `message.send:${messageId}` },
        );
      },
    });

    const fields = {
      workspaceId: payload.workspaceId,
      messageId: payload.messageId,
    };

    switch (outcome.kind) {
      case "ready":
        log.info("message rendered", fields);
        return;

      case "draft":
        // §3.1's manual channels and §6's confidence gate both land here. The
        // reason is what tells the operator which queue to look in.
        log.info("message held for a person", { ...fields, reason: outcome.reason });
        return;

      case "failed":
        log.warn("message render failed", fields);
        return;

      case "already_rendered":
        log.debug("message already rendered", fields);
        return;
    }
  },
});
