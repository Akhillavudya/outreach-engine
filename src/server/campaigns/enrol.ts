import { and, eq } from "drizzle-orm";

import type { ScopedDb } from "@/server/db/scoped";
import { recordActivity } from "@/server/leads/activity";
import { isUniqueViolation } from "@/server/leads/repository";

import { cancelPendingSteps } from "./stop";

/**
 * Enrolling one lead, and the three things an operator can then do to that
 * enrolment — `PLAN.md` §8 Phase 6: "Enrolment (single and bulk)."
 *
 * The bulk path lives in `src/server/leads/bulk.ts` with the other selection
 * actions. This is the single-lead path: the drawer's Enrol button and the `e`
 * shortcut on the grid, where the operator is looking at one person and expects
 * one sentence back.
 *
 * `nextRunAt` is set to `now` on enrolment. That is the whole handoff to the
 * scheduler: from here on the enrolment is a row the tick will find, and
 * nothing else needs to happen for the first email to go out.
 */

export type EnrolOutcome =
  | { kind: "enrolled"; enrollmentId: string; message: string }
  | { kind: "already"; enrollmentId: string; message: string }
  | { kind: "refused"; message: string };

export interface EnrolOptions {
  now?: Date;
}

/**
 * Puts one lead into one campaign.
 *
 * Idempotent through `unique (campaignId, leadId)` rather than a check — §0
 * rule 7. The read below exists to phrase the answer, not to decide it: two
 * clicks on Enrol land on the constraint, and the second is reported as
 * "already enrolled" rather than as an error.
 *
 * Deliberately not wrapped in a transaction. Absorbing a unique violation
 * inside one would leave the transaction aborted (`25P02`) and every later
 * statement failing — the same reasoning `recordUnsubscribe` documents.
 */
export async function enrolLead(
  data: ScopedDb,
  input: { leadId: string; campaignId: string },
  options: EnrolOptions = {},
): Promise<EnrolOutcome> {
  const now = options.now ?? new Date();

  const campaign = await data.campaigns.findById(input.campaignId);
  if (!campaign) return { kind: "refused", message: "That campaign no longer exists." };
  if (campaign.status === "archived") {
    return {
      kind: "refused",
      message: `${campaign.name} is archived. Restore it before enrolling anyone.`,
    };
  }

  const steps = await data.sequenceSteps.count((t) => eq(t.campaignId, campaign.id));
  if (steps === 0) {
    return {
      kind: "refused",
      message: `${campaign.name} has no steps yet. Add one and nothing will be sent until you do.`,
    };
  }

  const lead = await data.leads.findById(input.leadId);
  if (!lead) return { kind: "refused", message: "That lead no longer exists." };
  if (lead.doNotContact) {
    return { kind: "refused", message: "That lead is marked do-not-contact." };
  }
  if (!lead.email) {
    return {
      kind: "refused",
      message: "That lead has no email address, so a sequence has nowhere to send.",
    };
  }

  try {
    const enrollment = await data.enrollments.insert(
      {
        campaignId: campaign.id,
        leadId: lead.id,
        enrolledAt: now,
        // Due immediately: step 0's delay is measured from here.
        nextRunAt: now,
      },
      "enrollment.create",
    );

    await recordActivity(data, {
      leadId: lead.id,
      type: "enrolled",
      summary: `Enrolled in ${campaign.name}.`,
      metadata: { campaignId: campaign.id, enrollmentId: enrollment.id },
    });

    return {
      kind: "enrolled",
      enrollmentId: enrollment.id,
      message:
        campaign.status === "active"
          ? `Enrolled in ${campaign.name}. The first step goes out on the next tick.`
          : `Enrolled in ${campaign.name}. Nothing sends until the campaign is active.`,
    };
  } catch (cause) {
    if (!isUniqueViolation(cause)) throw cause;

    const existing = await data.enrollments.findFirst({
      where: (t) => and(eq(t.campaignId, campaign.id), eq(t.leadId, lead.id)),
    });

    return {
      kind: "already",
      enrollmentId: existing?.id ?? "",
      message: `Already enrolled in ${campaign.name}.`,
    };
  }
}

export type EnrollmentAction = "pause" | "resume" | "stop";

export interface EnrollmentActionResult {
  ok: boolean;
  message: string;
}

/**
 * Pause, resume, or stop one enrolment from the campaign's enrolled list.
 *
 * Pause and resume are symmetric on purpose and neither loses the schedule:
 * pausing clears `nextRunAt` so the tick cannot find the row, resuming sets it
 * to now so the tick reconsiders it immediately and re-derives the real due
 * time from the previous step's `sentAt`. Because the anchor is derived rather
 * than stored, a week-long pause does not fire a week of missed steps at once —
 * it dispatches the one step that is now due.
 */
export async function actOnEnrollment(
  data: ScopedDb,
  enrollmentId: string,
  action: EnrollmentAction,
  options: EnrolOptions = {},
): Promise<EnrollmentActionResult> {
  const now = options.now ?? new Date();
  const enrollment = await data.enrollments.findById(enrollmentId);
  if (!enrollment) return { ok: false, message: "That enrolment no longer exists." };

  const campaign = await data.campaigns.findById(enrollment.campaignId);
  const name = campaign?.name ?? "the campaign";

  switch (action) {
    case "pause": {
      if (enrollment.status !== "active") {
        return { ok: false, message: "Only a running enrolment can be paused." };
      }
      await data.enrollments.update(
        enrollmentId,
        { status: "paused", nextRunAt: null },
        "enrollment.paused",
      );
      await recordActivity(data, {
        leadId: enrollment.leadId,
        type: "enrolled",
        actor: "user",
        summary: `Sequence paused in ${name}.`,
        metadata: { enrollmentId, campaignId: enrollment.campaignId },
      });
      return { ok: true, message: `Paused in ${name}.` };
    }

    case "resume": {
      if (enrollment.status !== "paused") {
        return { ok: false, message: "Only a paused enrolment can be resumed." };
      }
      await data.enrollments.update(
        enrollmentId,
        { status: "active", nextRunAt: now },
        "enrollment.resumed",
      );
      await recordActivity(data, {
        leadId: enrollment.leadId,
        type: "enrolled",
        actor: "user",
        summary: `Sequence resumed in ${name}.`,
        metadata: { enrollmentId, campaignId: enrollment.campaignId },
      });
      return { ok: true, message: `Resumed in ${name}.` };
    }

    case "stop": {
      if (enrollment.status !== "active" && enrollment.status !== "paused") {
        return { ok: false, message: "That enrolment has already ended." };
      }

      await data.enrollments.update(
        enrollmentId,
        { status: "stopped_manual", nextRunAt: null, completedAt: now },
        "enrollment.stopped_manual",
      );

      // The pending steps go with it. An enrolment stopped by hand that still
      // has a rendered follow-up in `scheduled` would send it anyway, which is
      // precisely the bug §3.3 exists to prevent — the reason is different, the
      // failure is identical.
      const cancelled = await cancelPendingSteps(data, {
        leadId: enrollment.leadId,
        enrollmentIds: [enrollmentId],
        reason: "manual",
      });

      await recordActivity(data, {
        leadId: enrollment.leadId,
        type: "enrolled",
        actor: "user",
        summary: `Sequence stopped in ${name}${cancelled > 0 ? ` — ${cancelled} pending ${cancelled === 1 ? "step" : "steps"} cancelled` : ""}.`,
        metadata: { enrollmentId, campaignId: enrollment.campaignId, cancelled },
      });

      return {
        ok: true,
        message:
          cancelled > 0
            ? `Stopped in ${name}. ${cancelled} pending ${cancelled === 1 ? "step" : "steps"} cancelled.`
            : `Stopped in ${name}.`,
      };
    }
  }
}
