import { workspacesWithLiveMeetings } from "@/server/db/queries/meetings";
import { scopedDb, SYSTEM_ACTOR } from "@/server/db/scoped";
import {
  BRIEF_LEAD_TIME_MS,
  OUTCOME_GRACE_MS,
  tickMeetings,
} from "@/server/meetings/tick";

import { errorFields } from "../log";
import { QUEUES, meetingTickPayload } from "../queues";
import { defineJob, SEND_OPTIONS } from "./define";

/**
 * `meeting.tick` — §8 Phase 8's "Reminder tasks" and the prompting half of
 * "No-show handling", on a fifteen-minute cron.
 *
 * Fifteen minutes rather than five: nothing here is time-critical to the
 * minute. A reminder for tomorrow's call is equally useful whenever today it
 * appears, and the outcome question is asked two hours after a meeting ends. The
 * cost of the tick is one query per workspace with a live meeting, and most
 * workspaces most of the time have none.
 *
 * ## Concurrency is 1
 *
 * Two passes would both read the same meetings and both attempt the same task
 * inserts. Nothing would break — the `(meetingId, type)` unique index added in
 * migration 0007 is the guard, not this — but it is pure waste.
 *
 * ## Failures are per-workspace
 *
 * One tenant's problem must not cost every other tenant their reminders, so each
 * workspace is caught and counted. A throw from here is something unmodelled and
 * gets §5's five attempts.
 */
export const meetingTickJob = defineJob({
  queue: QUEUES.meetingTick,
  schema: meetingTickPayload,
  concurrency: 1,

  async handle(_payload, { log, boss }) {
    const now = new Date();

    // The same window `tickMeetings` works in, so a workspace is only visited
    // when it can actually have something to do.
    const workspaceIds = await workspacesWithLiveMeetings(
      new Date(now.getTime() - OUTCOME_GRACE_MS - 24 * 60 * 60 * 1_000),
      new Date(now.getTime() + BRIEF_LEAD_TIME_MS),
    );

    let reminders = 0;
    let outcomes = 0;
    let briefs = 0;
    let errored = 0;

    for (const workspaceId of workspaceIds) {
      const data = scopedDb(workspaceId, SYSTEM_ACTOR);

      try {
        const result = await tickMeetings(data, now);
        reminders += result.remindersCreated;
        outcomes += result.outcomeTasksCreated;

        for (const meetingId of result.briefsNeeded) {
          await boss.send(
            QUEUES.meetingBrief,
            { workspaceId, meetingId, force: false },
            // One brief per meeting even if two ticks overlap — and more to the
            // point, one LLM call.
            { ...SEND_OPTIONS, singletonKey: `meeting.brief:${meetingId}` },
          );
          briefs += 1;
        }
      } catch (cause) {
        errored += 1;
        log.warn("meeting tick failed for one workspace", {
          workspaceId,
          ...errorFields(cause),
        });
      }
    }

    const level = reminders + outcomes + briefs > 0 ? "info" : "debug";
    log[level]("meeting tick complete", {
      workspaces: workspaceIds.length,
      reminders,
      outcomes,
      briefs,
      errored,
    });
  },
});
