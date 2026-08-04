import { scopedDb, SYSTEM_ACTOR } from "@/server/db/scoped";
import { BriefError, generateMeetingBrief } from "@/server/meetings/brief";

import { errorFields } from "../log";
import { QUEUES, meetingBriefPayload } from "../queues";
import { defineJob } from "./define";

/**
 * `meeting.brief` — §8 Phase 8: "Pre-meeting brief generated from the lead's
 * timeline."
 *
 * ## Concurrency is 2, for the reason `reply.classify` gives
 *
 * This calls a rate-limited LLM tier (`docs/FREE_TIER.md`). Five at once against
 * a free-tier quota produces 429s, which become retries, which produce more
 * 429s. Two keeps a morning's bookings moving and leaves the ceiling as the
 * provider's rather than ours.
 *
 * ## What is retried
 *
 * A meeting that has been deleted, a lead that has been purged, and a model that
 * answered with nothing are all terminal: four more attempts would spend four
 * times as much to reach the same place, and `/meetings` shows the meeting with
 * a "write the brief" button either way. A missing `meeting.brief` prompt is a
 * deployment mistake rather than a bad meeting, so that one throws and is
 * eventually dead-lettered where it will be noticed.
 */
export const meetingBriefJob = defineJob({
  queue: QUEUES.meetingBrief,
  schema: meetingBriefPayload,
  concurrency: 2,

  async handle(payload, { log }) {
    const data = scopedDb(payload.workspaceId, SYSTEM_ACTOR);
    const fields = { workspaceId: payload.workspaceId, meetingId: payload.meetingId };

    try {
      const result = await generateMeetingBrief(data, payload.meetingId, {
        force: payload.force,
      });

      if (result.kind === "already_generated") {
        log.debug("meeting brief already written", fields);
        return;
      }

      log.info("meeting brief written", {
        ...fields,
        costUsd: result.usage.costUsd,
        model: result.usage.model,
        chars: result.brief.length,
      });
    } catch (cause) {
      if (cause instanceof BriefError && cause.kind !== "prompt_not_found") {
        log.warn("meeting brief could not be written", {
          ...fields,
          ...errorFields(cause),
        });
        return;
      }
      throw cause;
    }
  },
});
