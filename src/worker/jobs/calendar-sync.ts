import { mailboxesForCalendarSync } from "@/server/db/queries/meetings";
import { scopedDb, SYSTEM_ACTOR } from "@/server/db/scoped";
import { pullCalendarChanges } from "@/server/meetings/calendar";

import { errorFields } from "../log";
import { QUEUES, calendarSyncPayload } from "../queues";
import { defineJob } from "./define";

/**
 * `calendar.sync` — the inbound half of §8 Phase 8's "Google Calendar two-way
 * sync", on a five-minute cron.
 *
 * This is the job that makes the calendar authoritative rather than a copy. The
 * operator drags an event to a better time or deletes it after a phone call, and
 * without this pass the app goes on reminding them about a meeting that moved
 * and reporting a call that never happened. Cal.com does not learn about a
 * change made directly in Google either, so nothing else closes this loop.
 *
 * ## Concurrency is 1
 *
 * Two passes over the same mailbox would both spend the same sync token, and
 * Google invalidates a token once it has been used — the second pass would get
 * a 410 and trigger a needless full re-list. Serial is also barely slower: the
 * work is one HTTP round trip per mailbox.
 *
 * ## Failures are per-mailbox
 *
 * One tenant's dead grant must not abandon another tenant's calendar, so each
 * mailbox is caught and counted here rather than allowed to abort the pass. A
 * throw from this handler is therefore something unmodelled — the database is
 * gone — and gets §5's five attempts.
 */
export const calendarSyncJob = defineJob({
  queue: QUEUES.calendarSync,
  schema: calendarSyncPayload,
  concurrency: 1,

  async handle(_payload, { log }) {
    const candidates = await mailboxesForCalendarSync();

    let moved = 0;
    let cancelled = 0;
    let examined = 0;
    let errored = 0;
    let resynced = 0;

    for (const candidate of candidates) {
      const data = scopedDb(candidate.workspaceId, SYSTEM_ACTOR);

      try {
        const result = await pullCalendarChanges(data, candidate.mailboxId);
        examined += result.examined;
        moved += result.moved;
        cancelled += result.cancelled;
        if (result.resynced) resynced += 1;
      } catch (cause) {
        errored += 1;
        log.warn("calendar sync failed for one mailbox", {
          workspaceId: candidate.workspaceId,
          mailboxId: candidate.mailboxId,
          ...errorFields(cause),
        });
      }
    }

    if (resynced > 0) {
      log.warn("a calendar sync token had expired and the calendar was re-listed", {
        mailboxes: resynced,
      });
    }

    const level = moved + cancelled > 0 ? "info" : "debug";
    log[level]("calendar sync complete", {
      mailboxes: candidates.length,
      examined,
      moved,
      cancelled,
      errored,
    });
  },
});
