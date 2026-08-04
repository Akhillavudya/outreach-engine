import { and, eq } from "drizzle-orm";

import type { ScopedDb } from "@/server/db/scoped";

/**
 * The other half of `PLAN.md` §5's rule about automatic mail:
 *
 * "Auto-replies and out-of-office **do not** count as replies in analytics and
 * **do not** stop the sequence — they reschedule it."
 *
 * `campaigns/stop.ts` is the stopping half. This is the rescheduling one, and
 * the distinction is the whole reason both exist. A vacation responder is not a
 * conversation; treating it as one would end a sequence that had not yet reached
 * a human, and the prospect would never hear from us again because a mail server
 * answered on their behalf.
 *
 * What this deliberately does **not** touch:
 *
 *  - `currentStep` — the step that triggered the responder still counts as
 *    sent. Rewinding it would send the same email twice.
 *  - `status` — the enrolment stays `active`. A paused one was paused by a
 *    person or by a failure, and an out-of-office is not grounds to resume it.
 *
 * So the entire effect is on `nextRunAt`, which is exactly what
 * `enrollment.tick` reads. `DECISIONS.md` D27 already made `nextRunAt`
 * advisory — the tick recomputes the real due time from the previous step's
 * `sentAt` — so pushing it back delays the next look rather than corrupting the
 * schedule.
 */

export interface RescheduleResult {
  /** Enrolments whose next look was pushed back. */
  rescheduled: number;
  /** The furthest `nextRunAt` written, for the timeline sentence. */
  until: Date | null;
}

/**
 * Pushes every running sequence for a lead back to at least `until`.
 *
 * `Math.max` against the existing value, never a plain overwrite: an enrolment
 * already parked three weeks out — waiting on a long follow-up delay — must not
 * be pulled *forward* to three days by an out-of-office. The reschedule can only
 * ever delay.
 */
export async function rescheduleEnrollments(
  data: ScopedDb,
  leadId: string,
  until: Date,
  context: { reason: string; metadata?: Record<string, unknown> },
): Promise<RescheduleResult> {
  const active = await data.enrollments.findMany({
    where: (t) => and(eq(t.leadId, leadId), eq(t.status, "active")),
  });

  let rescheduled = 0;
  let furthest: Date | null = null;

  for (const enrollment of active) {
    const current = enrollment.nextRunAt?.getTime() ?? 0;
    if (current >= until.getTime()) continue;

    await data.enrollments.update(
      enrollment.id,
      { nextRunAt: until },
      "enrollment.rescheduled",
    );
    rescheduled += 1;
    furthest = until;
  }

  if (rescheduled > 0) {
    await data.activities.insert(
      {
        leadId,
        actor: "system",
        type: "sequence_rescheduled",
        summary: `${context.reason} — ${rescheduled} ${
          rescheduled === 1 ? "sequence" : "sequences"
        } pushed back to ${until.toISOString().slice(0, 10)}. Nothing was stopped.`,
        metadata: {
          ...(context.metadata ?? {}),
          until: until.toISOString(),
          rescheduled,
        },
      },
      "enrollment.rescheduled",
    );
  }

  return { rescheduled, until: furthest };
}
