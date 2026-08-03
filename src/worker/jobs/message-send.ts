import { scopedDb, SYSTEM_ACTOR } from "@/server/db/scoped";
import { sendMessage } from "@/server/sending/send";

import { QUEUES, messageSendPayload } from "../queues";
import { defineJob, SEND_OPTIONS } from "./define";

/**
 * `message.send` — `PLAN.md` §5.
 *
 * The job itself is thin on purpose: the check chain, the counter, the compose
 * step and the Gmail call all live in `src/server/sending/send.ts`, so the
 * integration tests that prove §8 Phase 5's Definition of Done exercise the real
 * code path without a queue in the way.
 *
 * ## Concurrency is 1, deliberately
 *
 * Sending is paced at one message per 45–240 seconds *per mailbox* (§3.3), so
 * there is nothing for a second worker on this queue to do except contend for
 * the same counter row. Serial execution also means the jitter deferral below
 * is exact rather than approximate: no two jobs can read the same "last sent"
 * timestamp and both decide they are clear to go.
 *
 * `WORKER_CONCURRENCY` still applies to every other queue.
 *
 * ## What is retried, and what is not
 *
 * The handler returns rather than throws for every outcome the system
 * understands — sent, skipped, deferred, already claimed. Those are decisions,
 * not failures, and each has already been written to the message row where the
 * operator can see it; throwing would retry a decision four more times and then
 * dead-letter it.
 *
 * It throws only when `sendMessage` throws, which means something outside the
 * modelled world broke: the database went away mid-send, or a bug escaped.
 * Those get §5's five attempts with exponential backoff.
 *
 * A *failed* send — Gmail rejected it, the token is dead — is likewise not
 * rethrown. `sendMessage` has already recorded the failure and decided whether
 * a retry could possibly help; a blind requeue of an ambiguous Gmail failure is
 * exactly how a prospect receives the same cold email twice.
 */
export const messageSendJob = defineJob({
  queue: QUEUES.messageSend,
  schema: messageSendPayload,
  concurrency: 1,

  async handle(payload, { log, boss }) {
    const data = scopedDb(payload.workspaceId, SYSTEM_ACTOR);
    const outcome = await sendMessage(data, payload.messageId);

    // No addresses, no subjects, no bodies — ids only (§8 Phase 10, "no PII").
    const fields = {
      workspaceId: payload.workspaceId,
      messageId: payload.messageId,
    };

    switch (outcome.kind) {
      case "sent":
        log.info("message sent", {
          ...fields,
          providerMessageId: outcome.providerMessageId,
        });
        return;

      case "skipped":
        // §5: "never a silent drop". The row carries the reason; this is the
        // operational half of the same statement.
        log.info("message skipped", { ...fields, skipReason: outcome.reason });
        return;

      case "deferred": {
        // §3.3's jitter. Rescheduled rather than slept through, so a worker
        // restart during the gap loses nothing and the queue stays free for
        // other mailboxes.
        await boss.send(QUEUES.messageSend, payload, {
          ...SEND_OPTIONS,
          startAfter: outcome.runAfter,
          // Collapses duplicates: a message deferred twice must not become two
          // jobs racing to send it.
          singletonKey: `message.send:${payload.messageId}`,
        });
        log.debug("message deferred for pacing", {
          ...fields,
          runAfter: outcome.runAfter.toISOString(),
        });
        return;
      }

      case "failed":
        log.warn("message failed", { ...fields, retryable: outcome.retryable });
        return;

      case "already_claimed":
        // §0 rule 7 working as intended: a redelivered job found the message
        // already in flight or already sent, and did nothing.
        log.debug("message already claimed", fields);
        return;
    }
  },
});
