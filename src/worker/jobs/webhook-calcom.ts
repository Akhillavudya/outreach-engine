import { parseCalcomWebhook } from "@/server/clients/calcom";
import { getWebhookEvent, markWebhookProcessed } from "@/server/db/queries/webhooks";
import { scopedDb, SYSTEM_ACTOR } from "@/server/db/scoped";
import { applyCalcomEvent } from "@/server/meetings/apply";

import { errorFields } from "../log";
import { QUEUES, webhookCalcomPayload } from "../queues";
import { defineJob, SEND_OPTIONS } from "./define";

/**
 * `webhook.calcom` — `PLAN.md` §5: "Booking created/rescheduled/cancelled →
 * upsert `meetings` → move lead stage → sync to Google Calendar."
 *
 * The route handler has already done the two things that cannot wait: it checked
 * the signature and it *claimed* the delivery in `webhookEvents`, which is what
 * makes §8 Phase 8's "a replayed webhook creates exactly one meeting" true. By
 * the time this job runs, the delivery is recorded and unique; everything left
 * is work that is allowed to be slow and allowed to be retried.
 *
 * ## What is retried, and what is recorded and dropped
 *
 * A payload this system cannot read will read exactly as badly in ten minutes,
 * so it is marked processed with the reason in `webhookEvents.error` and not
 * retried — the raw bytes stay in `payload` for whoever has to work out what
 * Cal.com changed. The same goes for a booking that matches no lead, which is
 * not a fault at all: it is the operator's dentist on the same Cal.com account.
 *
 * A database or queue failure throws and gets §5's five attempts, because those
 * do get better with time.
 */
export const webhookCalcomJob = defineJob({
  queue: QUEUES.webhookCalcom,
  schema: webhookCalcomPayload,
  concurrency: 2,

  async handle(payload, { log, boss }) {
    const fields = {
      workspaceId: payload.workspaceId,
      webhookEventId: payload.webhookEventId,
    };

    const stored = await getWebhookEvent(payload.webhookEventId);
    if (!stored) {
      log.warn("webhook event row is gone", fields);
      return;
    }

    if (stored.processedAt) {
      log.debug("webhook already processed", fields);
      return;
    }

    const parsed = parseCalcomWebhook(stored.payload);
    if (!parsed.ok) {
      log.warn("cal.com payload could not be read", {
        ...fields,
        reason: parsed.message,
      });
      await markWebhookProcessed(payload.webhookEventId, parsed.message);
      return;
    }

    const data = scopedDb(payload.workspaceId, SYSTEM_ACTOR);

    let outcome;
    try {
      outcome = await applyCalcomEvent(data, { event: parsed.event });
    } catch (cause) {
      // Left unprocessed on purpose: this is the retryable branch, and marking
      // it processed would mean the retry found nothing to do.
      log.error("cal.com booking could not be applied", {
        ...fields,
        ...errorFields(cause),
      });
      throw cause;
    }

    switch (outcome.kind) {
      case "applied": {
        log.info("cal.com booking applied", {
          ...fields,
          event: outcome.event,
          meetingId: outcome.meeting.id,
          stage: outcome.stage,
          taskCreated: outcome.taskCreated,
        });

        // The calendar write is its own job: it is an external call with its own
        // retry budget, and a Google outage must not make this delivery look
        // unprocessed and replay the stage change.
        await boss.send(
          QUEUES.calendarPush,
          { workspaceId: payload.workspaceId, meetingId: outcome.meeting.id },
          SEND_OPTIONS,
        );

        // A brief is only worth writing for a meeting that is still going to
        // happen. `meeting.tick` picks up anything booked further out.
        if (outcome.event === "booked" || outcome.event === "rescheduled") {
          await boss.send(
            QUEUES.meetingBrief,
            {
              workspaceId: payload.workspaceId,
              meetingId: outcome.meeting.id,
              force: false,
            },
            { ...SEND_OPTIONS, singletonKey: `meeting.brief:${outcome.meeting.id}` },
          );
        }
        break;
      }

      case "unmatched":
        // Not an error. See `meetings/apply.ts` — refusing to invent a lead from
        // a booking is the same boundary `DECISIONS.md` D33 draws for inbound
        // mail, and it is what keeps strangers out of the prospect database.
        log.info("cal.com booking matched no lead", {
          ...fields,
          reason: outcome.reason,
        });
        break;

      case "unknown_booking":
        log.info("cal.com event for a booking this system never created", {
          ...fields,
          uid: outcome.uid,
        });
        break;

      case "ignored":
        log.debug("cal.com trigger not acted on", {
          ...fields,
          trigger: outcome.trigger,
        });
        break;
    }

    await markWebhookProcessed(payload.webhookEventId);
  },
});
