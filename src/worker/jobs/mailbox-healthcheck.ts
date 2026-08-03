import { mailboxesDueForRefresh } from "@/server/db/queries/sending";
import { scopedDb, SYSTEM_ACTOR } from "@/server/db/scoped";
import { accessTokenFor, MailboxError } from "@/server/sending/mailbox";

import { errorFields } from "../log";
import { QUEUES, mailboxHealthcheckPayload } from "../queues";
import { defineJob } from "./define";

/**
 * `mailbox.healthcheck` — `PLAN.md` §5, cron `0 * * * *`:
 *
 * "Refresh OAuth tokens before expiry, mark mailboxes degraded on repeated
 * failure, alert the operator in-app."
 *
 * Google's access tokens last an hour, so an hourly pass keeps every connected
 * mailbox holding a live one. The value of doing it here rather than lazily at
 * send time is that a *revoked* grant is discovered while the operator is
 * awake, not at 09:00 on the morning a sequence was due to go out — §7's "Gmail
 * disconnected — reconnect to resume sending" is only useful if it appears
 * before the sends do.
 *
 * The status transitions themselves live in `sending/mailbox.ts`:
 * `accessTokenFor` marks a mailbox `disconnected` on `invalid_grant` and
 * `degraded` when Google is merely unreachable, so this job does not duplicate
 * that judgement — it just makes sure the code that holds it runs on a clock.
 * The in-app alert is the mailbox's own `status` and `lastError`, which the
 * settings screen renders.
 */

/** Refresh anything expiring within the next two hours. */
const LOOKAHEAD_MS = 2 * 60 * 60 * 1_000;

export const mailboxHealthcheckJob = defineJob({
  queue: QUEUES.mailboxHealthcheck,
  schema: mailboxHealthcheckPayload,
  concurrency: 1,

  async handle(_payload, { log }) {
    const due = await mailboxesDueForRefresh(new Date(Date.now() + LOOKAHEAD_MS));
    if (due.length === 0) {
      log.debug("no mailboxes due for refresh");
      return;
    }

    let refreshed = 0;
    let failed = 0;

    for (const ref of due) {
      // Scoped per mailbox: the cross-workspace read above returned ids only,
      // and every write from here is filtered by the data layer as usual.
      const data = scopedDb(ref.workspaceId, SYSTEM_ACTOR);
      const mailbox = await data.mailboxes.findById(ref.id);
      if (!mailbox) continue;

      try {
        // Forces the refresh path by evaluating against a clock two hours ahead.
        await accessTokenFor(data, mailbox, { now: new Date(Date.now() + LOOKAHEAD_MS) });
        refreshed += 1;
      } catch (cause) {
        failed += 1;
        // One dead grant must not abandon the other mailboxes, and the row has
        // already been marked by `accessTokenFor` — nothing is lost by
        // continuing.
        log.warn("mailbox refresh failed", {
          mailboxId: ref.id,
          workspaceId: ref.workspaceId,
          needsReconnect: cause instanceof MailboxError && cause.kind !== "transient",
          ...errorFields(cause),
        });
      }
    }

    log.info("mailbox healthcheck complete", {
      checked: due.length,
      refreshed,
      failed,
    });
  },
});
