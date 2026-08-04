"use server";

import { revalidatePath } from "next/cache";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";

import { requireSession } from "@/server/auth";
import { updateWorkspaceSettings } from "@/server/db/queries/workspace";
import { scopedDb } from "@/server/db/scoped";
import { enqueueCalendarPush, enqueueMeetingBrief } from "@/server/jobs/queue";
import { isUniqueViolation } from "@/server/leads/repository";

import { MEETING_POLICY, stageFor, type MeetingEvent } from "./stage";

/**
 * The `/meetings` screen's entry points — `PLAN.md` §7: "Every automated
 * decision must be visible and reversible."
 *
 * Same shape as `src/server/sending/actions.ts`: authenticate, validate,
 * delegate, return a sentence rather than an exception. The consequences of an
 * outcome live in `./stage.ts`, shared with the webhook and the calendar sync,
 * so a meeting the operator marks cancelled behaves exactly like one Cal.com
 * reported cancelled.
 */

export type ActionResult<T = unknown> = ({ ok: true } & T) | { ok: false; error: string };

const MEETINGS_PATH = "/meetings";
const SETTINGS_PATH = "/settings";

/* -------------------------------------------------------------------------
 * The booking link
 * ---------------------------------------------------------------------- */

const bookingUrlSchema = z.object({
  /**
   * Empty clears it. `z.url` rather than a Cal.com-specific pattern: the
   * product is not tied to Cal.com's domain, and an operator on a self-hosted
   * instance or another scheduler should not have to fight the field.
   */
  bookingUrl: z.string().trim().max(500),
});

export async function updateBookingUrlAction(
  input: z.infer<typeof bookingUrlSchema>,
): Promise<ActionResult> {
  const parsed = bookingUrlSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "That link is too long." };

  const raw = parsed.data.bookingUrl;
  if (raw.length > 0) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return {
        ok: false,
        error: "That is not a full URL. Paste the whole link, starting with https://.",
      };
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return { ok: false, error: "The booking link must be an http or https URL." };
    }
  }

  const session = await requireSession();
  await updateWorkspaceSettings(session.workspaceId, {
    bookingUrl: raw.length > 0 ? raw : null,
  });

  revalidatePath(SETTINGS_PATH);
  return { ok: true };
}

/* -------------------------------------------------------------------------
 * Outcomes
 * ---------------------------------------------------------------------- */

const outcomeSchema = z.object({
  meetingId: z.uuid(),
  outcome: z.enum(["completed", "no_show", "cancelled"]),
});

/**
 * Records what actually happened on a call.
 *
 * `meeting.tick` raises the question two hours after a meeting ends and this
 * answers it. The tick deliberately never answers it itself — this system has
 * no way of knowing whether anyone joined, and guessing would either inflate
 * Phase 9's numbers or libel a prospect who did show up.
 */
export async function setMeetingOutcomeAction(
  input: z.infer<typeof outcomeSchema>,
): Promise<ActionResult> {
  const parsed = outcomeSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };

  const session = await requireSession();
  const data = scopedDb(session.workspaceId, { userId: session.userId });

  const meeting = await data.meetings.findById(parsed.data.meetingId);
  if (!meeting) return { ok: false, error: "That meeting no longer exists." };

  const event: MeetingEvent = parsed.data.outcome;
  const policy = MEETING_POLICY[event];
  const now = new Date();

  await data.meetings.update(meeting.id, { status: policy.status }, `meeting.${event}`);

  const lead = await data.leads.findById(meeting.leadId);
  const stage = lead ? stageFor(event, lead.stage) : null;
  if (lead && stage) {
    await data.leads.update(lead.id, { stage }, `lead.meeting_${event}`);
  }

  // Whatever the operator was being asked is now answered.
  await completeOpenTasks(data, meeting.id, ["meeting_outcome", "meeting_reminder"]);

  if (policy.task && event === "cancelled") {
    try {
      await data.tasks.insert(
        {
          leadId: meeting.leadId,
          meetingId: meeting.id,
          type: policy.task.type,
          title: policy.task.title,
          dueAt: now,
        },
        "task.meeting",
      );
    } catch (cause) {
      if (!isUniqueViolation(cause)) throw cause;
    }
  }

  await data.activities.insert(
    {
      leadId: meeting.leadId,
      actor: "user",
      type: `meeting_${event}`,
      summary: sentence(event, stage),
      metadata: { meetingId: meeting.id, source: "operator" },
    },
    "meeting.activity",
  );

  // A cancelled meeting has to come off the calendar too, or the operator's day
  // still shows a call that is not happening.
  if (!policy.keepsCalendarEvent) {
    await enqueueCalendarPush({
      workspaceId: session.workspaceId,
      meetingId: meeting.id,
    });
  }

  revalidatePath(MEETINGS_PATH);
  return { ok: true };
}

/* -------------------------------------------------------------------------
 * Briefs
 * ---------------------------------------------------------------------- */

const briefSchema = z.object({ meetingId: z.uuid() });

/**
 * "Write the brief now."
 *
 * `meeting.tick` generates briefs a day ahead, which is the wrong answer when
 * the operator books a call for this afternoon or wants a fresh one after
 * adding notes. Queued rather than run inline: it is a model call, and a Server
 * Action that waits on one gives the operator a spinner for ten seconds.
 */
export async function regenerateBriefAction(
  input: z.infer<typeof briefSchema>,
): Promise<ActionResult> {
  const parsed = briefSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };

  const session = await requireSession();
  const data = scopedDb(session.workspaceId, { userId: session.userId });

  const meeting = await data.meetings.findById(parsed.data.meetingId);
  if (!meeting) return { ok: false, error: "That meeting no longer exists." };

  // Cleared here rather than in the job so the page immediately shows the brief
  // as pending — otherwise the button looks like it did nothing for ten seconds.
  await data.meetings.update(
    meeting.id,
    { brief: null, briefGeneratedAt: null },
    "meeting.brief_cleared",
  );

  await enqueueMeetingBrief({
    workspaceId: session.workspaceId,
    meetingId: meeting.id,
    force: true,
  });

  revalidatePath(MEETINGS_PATH);
  return { ok: true };
}

/* -------------------------------------------------------------------------
 * Helpers
 * ---------------------------------------------------------------------- */

async function completeOpenTasks(
  data: ReturnType<typeof scopedDb>,
  meetingId: string,
  types: string[],
): Promise<void> {
  const tasks = await data.tasks.findMany({
    where: (t) => and(eq(t.meetingId, meetingId), inArray(t.type, types)),
  });

  for (const task of tasks) {
    if (task.completedAt) continue;
    await data.tasks.update(task.id, { completedAt: new Date() }, "task.completed");
  }
}

function sentence(event: MeetingEvent, stage: string | null): string {
  switch (event) {
    case "completed":
      return "Marked the call as held.";
    case "no_show":
      return "Marked as a no-show.";
    case "cancelled":
      return stage
        ? `Cancelled by hand. Moved back to ${stage} — the sequence stays stopped.`
        : "Cancelled by hand.";
    default:
      return "Updated the meeting.";
  }
}
