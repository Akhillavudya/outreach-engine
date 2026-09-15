import { CalendarError } from "@/server/clients/google";
import { scopedDb, SYSTEM_ACTOR } from "@/server/db/scoped";
import { pushMeetingToCalendar } from "@/server/meetings/calendar";
import { MailboxError } from "@/server/sending/mailbox";

import { errorFields } from "../log";
import { QUEUES, calendarPushPayload } from "../queues";
import { defineJob } from "./define";

/**
 * `calendar.push` — the outbound half of §8 Phase 8's "Google Calendar two-way
 * sync".
 *
 * ## Concurrency is 2
 *
 * These are writes to one Google project's quota. Five at once buys nothing —
 * bookings arrive one at a time — and Google's per-user rate limits are easier
 * to stay inside than to recover from.
 *
 * ## What is retried
 *
 * A calendar fault that needs a human — no calendar scope on the grant, or an
 * account that has never opened Google Calendar — is terminal until they act,
 * and five retries would produce five identical 403s and a dead-letter that
 * says nothing the settings screen has not already said. `pushMeetingToCalendar`
 * returns `skipped: calendar_blocked` for those, having recorded the reason on
 * the mailbox's calendar columns.
 *
 * Everything else — a 5xx, a timeout, an expired token — throws and gets §5's
 * five attempts. Retrying is safe here in a way it is not for a Gmail send: the
 * event id is derived from the meeting id, so a repeat overwrites rather than
 * duplicating.
 *
 * ## What this job may never do
 *
 * Stop email going out. A calendar is a convenience; the outreach is the
 * product. Nothing on this path writes `mailboxes.status`, and the separate
 * `calendarStatus` column exists to make that impossible rather than merely
 * intended — see `src/server/sending/mailbox.ts`.
 */
export const calendarPushJob = defineJob({
  queue: QUEUES.calendarPush,
  schema: calendarPushPayload,
  concurrency: 2,

  async handle(payload, { log }) {
    const data = scopedDb(payload.workspaceId, SYSTEM_ACTOR);
    const fields = { workspaceId: payload.workspaceId, meetingId: payload.meetingId };

    try {
      const result = await pushMeetingToCalendar(data, payload.meetingId);

      if (result.kind === "skipped") {
        // `no_scope` is the Phase 8 reconnect; `no_mailbox` is either none
        // connected or more than one; `calendar_blocked` is Google refusing an
        // account that has no calendar. None is something a retry fixes, and
        // none of them affects sending.
        const level = result.reason === "calendar_blocked" ? "warn" : "info";
        log[level]("calendar push skipped", { ...fields, reason: result.reason });
        return;
      }

      log.info("calendar updated", {
        ...fields,
        outcome: result.kind,
        ...(result.kind === "written" ? { eventId: result.eventId } : {}),
      });
    } catch (cause) {
      if (cause instanceof CalendarError && cause.needsAttention) {
        log.warn("calendar refused the write until the operator acts", {
          ...fields,
          ...errorFields(cause),
        });
        return;
      }
      if (cause instanceof MailboxError && cause.kind !== "transient") {
        log.warn("mailbox cannot authorise a calendar write", {
          ...fields,
          ...errorFields(cause),
        });
        return;
      }
      throw cause;
    }
  },
});
