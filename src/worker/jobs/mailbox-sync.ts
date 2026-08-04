import { runMailboxSync } from "@/server/inbox/sync";

import { QUEUES, mailboxSyncPayload } from "../queues";
import { defineJob, SEND_OPTIONS } from "./define";

/**
 * `mailbox.sync` — `PLAN.md` §5, on a two-minute cron:
 *
 * "Gmail History API delta sync from stored `historyId`. Match inbound messages
 * to threads → create `replies`, detect bounces from DSN messages. Fan out to
 * `reply.classify`. Full re-sync fallback if the history ID has expired."
 *
 * Two minutes is what makes §8 Phase 7's "replies appear within 2 minutes"
 * true, and it is affordable because a quiet mailbox costs one `history.list`
 * call per pass that returns nothing.
 *
 * ## Concurrency is 1
 *
 * Two passes over the same mailbox would both read the same cursor and both
 * process the same page. Nothing would break — `replies.providerMessageId` is
 * unique and the bounce path checks for its own activity row — but it doubles
 * the Gmail quota spend to achieve exactly nothing. The work is I/O-bound
 * against one provider, so serial is also barely slower.
 *
 * ## What is retried
 *
 * `runMailboxSync` swallows per-mailbox failures itself and reports a count, so
 * one dead grant cannot abandon another tenant's replies. A throw from here is
 * therefore something unmodelled — the database is gone, the queue is gone —
 * and gets §5's five attempts.
 */
export const mailboxSyncJob = defineJob({
  queue: QUEUES.mailboxSync,
  schema: mailboxSyncPayload,
  concurrency: 1,

  async handle(_payload, { log, boss }) {
    const result = await runMailboxSync({
      async onReplyStored({ workspaceId, replyId }) {
        await boss.send(
          QUEUES.replyClassify,
          { workspaceId, replyId },
          // One classification per reply even if this job somehow ran twice.
          { ...SEND_OPTIONS, singletonKey: `reply.classify:${replyId}` },
        );
      },
    });

    const totals = result.mailboxes.reduce(
      (sum, mailbox) => ({
        fetched: sum.fetched + mailbox.fetched,
        replies: sum.replies + mailbox.repliesStored,
        bounces: sum.bounces + mailbox.bouncesHandled,
        discarded: sum.discarded + mailbox.discarded,
        duplicates: sum.duplicates + mailbox.duplicates,
      }),
      { fetched: 0, replies: 0, bounces: 0, discarded: 0, duplicates: 0 },
    );

    // Named rather than counted: a mailbox still on Phase 5's send-only grant
    // is silently finding no replies, and the operator needs to be told which
    // one to reconnect.
    const needReconnect = result.mailboxes
      .filter((mailbox) => mailbox.skipped === "no_read_scope")
      .map((mailbox) => mailbox.mailboxId);

    if (needReconnect.length > 0) {
      log.warn("mailboxes cannot be synced until they are reconnected", {
        mailboxIds: needReconnect,
      });
    }

    if (result.mailboxes.some((mailbox) => mailbox.resynced)) {
      log.warn(
        "a history cursor had expired and the mailbox was re-synced from a search",
      );
    }

    const level = totals.replies + totals.bounces > 0 ? "info" : "debug";
    log[level]("mailbox sync complete", {
      mailboxes: result.mailboxes.length,
      errored: result.errored,
      ...totals,
    });
  },
});
