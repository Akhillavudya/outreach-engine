import { asc, eq } from "drizzle-orm";

import type { SkipReason } from "@/server/db/enums";
import { claimEnrollment, dueEnrollments } from "@/server/db/queries/campaigns";
import { scopedDb, SYSTEM_ACTOR, type ScopedDb } from "@/server/db/scoped";
import type { TenantRow } from "@/server/db/tenancy";
import { isUniqueViolation } from "@/server/leads/repository";
import { errorFields, logger } from "@/server/observability/log";
import { resolveSendingWindow } from "@/server/sending/checks";
import {
  isWithinWindow,
  nextWindowOpening,
  type SendingWindow,
} from "@/server/sending/window";

import {
  ENROLLMENT_LEASE_MS,
  RECHECK_MS,
  retryPlanFor,
  STALL_LIMIT_MS,
  stepDueAt,
} from "./schedule";

/**
 * `enrollment.tick` — `PLAN.md` §5:
 *
 * "Find `active` enrollments with `nextRunAt <= now()` inside their campaign's
 * sending window. Create a `messages` row with status `scheduled` and an
 * idempotency key of `${enrollmentId}:${stepIndex}`. Fan out to
 * `message.render`."
 *
 * **This is also where `nextRunAt` advances**, which §5 lists under
 * `message.send`. `DECISIONS.md` D27 records why. In short: `deliver()` already
 * performs an irreversible external side effect and then writes three rows; a
 * fourth write after the Gmail call means a crash can leave a sent message
 * beside an enrollment that never advanced — a silently stalled sequence, which
 * §10 explicitly calls "not done". Deriving the next due time from the previous
 * step's `sentAt` is idempotent and self-healing instead: the tick recomputes
 * the same answer every five minutes until it lands. It also removes the
 * special case for manual channels, which never reach `send.ts` at all — "mark
 * as sent" writes `sentAt`, and the identical rule picks it up.
 *
 * The cost, accepted: `nextRunAt` can lag by up to one recheck interval plus
 * one tick, on delays measured in days.
 *
 * **Nothing here reads the clock directly.** `now` is a parameter all the way
 * down, because §8 Phase 6's Definition of Done requires a four-step sequence
 * to run end to end against a simulated clock.
 */

export interface TickDeps {
  now?: Date;
  limit?: number;
  /**
   * A step was dispatched. The worker enqueues `message.render`; the
   * integration test renders and sends inline.
   */
  onMessageCreated?: (input: {
    workspaceId: string;
    messageId: string;
    enrollmentId: string;
    stepIndex: number;
  }) => Promise<void>;
  /**
   * A previously skipped step was put back to `scheduled` — it is already
   * rendered, so it needs sending, not rendering.
   */
  onMessageRevived?: (input: {
    workspaceId: string;
    messageId: string;
    runAfter: Date;
  }) => Promise<void>;
}

export interface TickResult {
  considered: number;
  claimed: number;
  /** Steps dispatched — new `messages` rows. */
  dispatched: number;
  /** Skipped steps put back for another attempt. */
  revived: number;
  completed: number;
  paused: number;
  stopped: number;
  /** Enrollments left for later — waiting on a delay, a window, or a person. */
  parked: number;
  /** Enrollments whose handler threw. Logged and skipped, never fatal. */
  errored: number;
}

/**
 * One pass over every workspace's due enrollments.
 *
 * A failing enrollment logs and the loop continues — the posture
 * `mailbox-healthcheck.ts` already takes. One malformed campaign must not stop
 * every other tenant's follow-ups, and the row will be reconsidered next tick.
 */
export async function runEnrollmentTick(deps: TickDeps = {}): Promise<TickResult> {
  const now = deps.now ?? new Date();
  const result: TickResult = {
    considered: 0,
    claimed: 0,
    dispatched: 0,
    revived: 0,
    completed: 0,
    paused: 0,
    stopped: 0,
    parked: 0,
    errored: 0,
  };

  const due = await dueEnrollments(now, deps.limit ?? 500);
  result.considered = due.length;

  for (const ref of due) {
    // Ids only crossed the tenant boundary; every write below is scoped.
    const data = scopedDb(ref.workspaceId, SYSTEM_ACTOR);

    const claimed = await claimEnrollment({
      workspaceId: ref.workspaceId,
      enrollmentId: ref.id,
      now,
      leaseUntil: new Date(now.getTime() + ENROLLMENT_LEASE_MS),
    });
    if (!claimed) continue;
    result.claimed += 1;

    try {
      const outcome = await advanceEnrollment(data, ref.id, now, deps);
      tally(result, outcome);
    } catch (cause) {
      result.errored += 1;
      logger.error("enrollment failed", {
        job: "enrollment.tick",
        enrollmentId: ref.id,
        workspaceId: ref.workspaceId,
        cause,
        ...errorFields(cause),
      });
    }
  }

  return result;
}

export type AdvanceOutcome =
  | { kind: "dispatched"; messageId: string; stepIndex: number }
  | { kind: "revived"; messageId: string; runAfter: Date }
  | { kind: "completed" }
  | { kind: "paused"; reason: string }
  | { kind: "stopped"; reason: string }
  | { kind: "parked"; until: Date; reason: string }
  | { kind: "skipped" };

function tally(result: TickResult, outcome: AdvanceOutcome): void {
  switch (outcome.kind) {
    case "dispatched":
      result.dispatched += 1;
      break;
    case "revived":
      result.revived += 1;
      break;
    case "completed":
      result.completed += 1;
      break;
    case "paused":
      result.paused += 1;
      break;
    case "stopped":
      result.stopped += 1;
      break;
    case "parked":
      result.parked += 1;
      break;
    case "skipped":
      break;
  }
}

/**
 * Walks one enrollment forward by at most one step.
 *
 * "At most one" is the invariant that makes a long pause safe: an enrollment
 * resumed after a fortnight dispatches the single step that is now due, not the
 * four it would have sent had nobody paused it.
 */
export async function advanceEnrollment(
  data: ScopedDb,
  enrollmentId: string,
  now: Date,
  deps: TickDeps = {},
): Promise<AdvanceOutcome> {
  const enrollment = await data.enrollments.findById(enrollmentId);
  if (!enrollment || enrollment.status !== "active") return { kind: "skipped" };

  const campaign = await data.campaigns.findById(enrollment.campaignId);

  // Re-checked after the claim: the operator may have paused the campaign
  // between `dueEnrollments` and here. Putting `nextRunAt` back to now rather
  // than clearing it keeps resuming lossless — a paused campaign's rows are
  // invisible to the query anyway, so this cannot spin.
  if (!campaign || campaign.status !== "active") {
    await park(data, enrollmentId, now);
    return { kind: "parked", until: now, reason: "The campaign is not active." };
  }

  const lead = await data.leads.findById(enrollment.leadId);
  if (!lead) {
    // `leads` cascades to `enrollments`, so this should be unreachable. If it
    // happens anyway, ending the enrollment beats rechecking a ghost forever.
    await data.enrollments.update(
      enrollmentId,
      { status: "completed", nextRunAt: null, completedAt: now },
      "enrollment.completed",
    );
    return { kind: "completed" };
  }

  const steps = await data.sequenceSteps.findMany({
    where: (t) => eq(t.campaignId, campaign.id),
    orderBy: (t) => asc(t.stepIndex),
  });

  const step = steps.find((row) => row.stepIndex === enrollment.currentStep);
  if (!step) {
    // Past the last step — or the operator shortened the sequence underneath a
    // mid-flight enrollment, which lands here identically and correctly.
    await complete(data, enrollment, campaign.name, now);
    return { kind: "completed" };
  }

  /* ---------------------------------------------------------------------
   * 1. What happened to the previous step
   * ------------------------------------------------------------------ */

  const window = resolveSendingWindow({
    mailbox: await loadMailboxWindow(data, campaign.mailboxId),
    campaignWindow: {
      sendingDays: campaign.sendingDays,
      windowStart: campaign.windowStart,
      windowEnd: campaign.windowEnd,
    },
    leadTimezone: lead.timezone,
  });

  let anchor: Date;

  if (enrollment.currentStep === 0) {
    // Enrolment is treated as "step −1's send". That is what removes the
    // special case for step 0 — every step, including the first, is
    // `previousSend + delay`.
    anchor = enrollment.enrolledAt;
  } else {
    const previous = await findStepMessage(
      data,
      enrollmentId,
      enrollment.currentStep - 1,
    );

    if (!previous) {
      await completeWithNote(
        data,
        enrollment,
        now,
        "The previous step's message is missing, so there is nothing to schedule from.",
      );
      return { kind: "completed" };
    }

    switch (previous.status) {
      case "sent": {
        if (!previous.sentAt) {
          await pause(data, enrollment, now, "A sent step has no send time recorded.");
          return { kind: "paused", reason: "missing sentAt" };
        }
        anchor = previous.sentAt;
        break;
      }

      case "scheduled":
      case "queued": {
        // In flight. This is what resolves the 5-minute tick against §3.3's
        // 45–240 second jitter: the send has been dispatched and simply has not
        // landed yet, so the honest answer is "look again shortly".
        const stalled = await guardStall(data, enrollment, previous, now, campaign.name);
        if (stalled) return stalled;

        const until = new Date(now.getTime() + RECHECK_MS.inFlight);
        await park(data, enrollmentId, until);
        return { kind: "parked", until, reason: "The previous step has not sent yet." };
      }

      case "draft": {
        // Waiting on a person — `/drafts` or `/tasks`. People work in hours.
        const stalled = await guardStall(data, enrollment, previous, now, campaign.name);
        if (stalled) return stalled;

        const until = new Date(now.getTime() + RECHECK_MS.awaitingApproval);
        await park(data, enrollmentId, until);
        return {
          kind: "parked",
          until,
          reason: "The previous step is awaiting approval.",
        };
      }

      case "failed": {
        // §5 allows five attempts; reaching `failed` means they are spent.
        // Continuing would hide a broken mailbox behind a healthy-looking
        // sequence, and every later step would fail the same way.
        await pause(
          data,
          enrollment,
          now,
          `Step ${previous.stepIndexLabel} failed: ${previous.error ?? "no reason recorded"}`,
        );
        return { kind: "paused", reason: "previous step failed" };
      }

      case "skipped": {
        const plan = retryPlanFor(previous.skipReason ?? "mailbox_unhealthy", {
          now,
          window,
        });

        switch (plan.kind) {
          case "stop": {
            await stop(data, enrollment, now, previous.skipReason, plan.summary);
            return { kind: "stopped", reason: plan.summary };
          }
          case "pause": {
            await pause(data, enrollment, now, plan.summary);
            return { kind: "paused", reason: plan.summary };
          }
          case "revive": {
            // The same row goes back — `currentStep` does not move. A fresh row
            // per attempt would leave one skipped message per retry on the
            // timeline for something the prospect never experienced.
            await data.messages.update(
              previous.id,
              {
                status: "scheduled",
                skipReason: null,
                error: null,
                scheduledAt: plan.at,
              },
              "message.revived",
            );
            await park(data, enrollmentId, new Date(plan.at.getTime() + 60_000));
            await deps.onMessageRevived?.({
              workspaceId: data.workspaceId,
              messageId: previous.id,
              runAfter: plan.at,
            });
            return { kind: "revived", messageId: previous.id, runAfter: plan.at };
          }
          case "proceed": {
            // `operator_skipped`: the step counts as having happened, and the
            // moment they skipped it is what the next delay runs from.
            anchor = previous.updatedAt;
            break;
          }
        }
        break;
      }
    }
  }

  /* ---------------------------------------------------------------------
   * 2. Is this step due, and may it go now
   * ------------------------------------------------------------------ */

  const dueAt = stepDueAt(anchor, step);

  if (dueAt.getTime() > now.getTime()) {
    // Parked at the *window-adjusted* due time, so a step that falls due at
    // 03:00 wakes the tick at 09:00 rather than six hours early.
    const until = withinWindow(window, dueAt);
    await park(data, enrollmentId, until);
    return { kind: "parked", until, reason: "Not due yet." };
  }

  // The highest-impact trap in this phase: creating a message outside the
  // window turns the step into a permanent `outside_window` skip, and a
  // sequence that dies overnight looks exactly like one that is running.
  if (window && !isWithinWindow(window, now)) {
    const opening = nextWindowOpening(window, now);
    if (!opening) {
      await pause(
        data,
        enrollment,
        now,
        "The sending window can never open — no sending days, or an end before the start.",
      );
      return { kind: "paused", reason: "unusable window" };
    }
    await park(data, enrollmentId, opening);
    return { kind: "parked", until: opening, reason: "Outside the sending window." };
  }

  /* ---------------------------------------------------------------------
   * 3. Dispatch
   * ------------------------------------------------------------------ */

  const message = await createStepMessage(data, {
    enrollment,
    stepId: step.id,
    stepIndex: step.stepIndex,
    channel: step.channel,
    now,
  });

  // Advanced even on the last step: completion happens on the *next* tick, once
  // the final send is confirmed, which is what keeps `completed` honest.
  await data.enrollments.update(
    enrollmentId,
    {
      currentStep: enrollment.currentStep + 1,
      nextRunAt: new Date(now.getTime() + RECHECK_MS.afterDispatch),
    },
    "enrollment.advanced",
  );

  await data.activities.insert(
    {
      leadId: enrollment.leadId,
      actor: "system",
      type: "sequence_step_scheduled",
      summary: `${campaign.name} — step ${step.stepIndex + 1} of ${steps.length} queued.`,
      metadata: {
        enrollmentId,
        campaignId: campaign.id,
        messageId: message.id,
        stepIndex: step.stepIndex,
        channel: step.channel,
      },
    },
    "enrollment.advanced",
  );

  await deps.onMessageCreated?.({
    workspaceId: data.workspaceId,
    messageId: message.id,
    enrollmentId,
    stepIndex: step.stepIndex,
  });

  return { kind: "dispatched", messageId: message.id, stepIndex: step.stepIndex };
}

/* -------------------------------------------------------------------------
 * Writes
 * ---------------------------------------------------------------------- */

type Enrollment = TenantRow<"enrollments">;

/**
 * Creates the step's message row, or adopts the one already there.
 *
 * §0 rule 7: `unique (idempotencyKey)` *is* the mechanism. `${enrollmentId}:${stepIndex}`
 * is collision-free because enrollment ids are uuidv7 — do not be tempted to
 * shorten it to something campaign-scoped later. The key is globally unique,
 * not workspace-scoped, which the index reflects.
 */
async function createStepMessage(
  data: ScopedDb,
  input: {
    enrollment: Enrollment;
    stepId: string;
    stepIndex: number;
    channel: "email" | "linkedin_manual" | "whatsapp_manual";
    now: Date;
  },
): Promise<TenantRow<"messages">> {
  const idempotencyKey = `${input.enrollment.id}:${input.stepIndex}`;

  try {
    return await data.messages.insert(
      {
        leadId: input.enrollment.leadId,
        enrollmentId: input.enrollment.id,
        stepId: input.stepId,
        channel: input.channel,
        direction: "outbound",
        // Not `draft`: `/drafts` filters on that status, and a row with no body
        // yet would show the operator an empty email to approve.
        status: "scheduled",
        scheduledAt: input.now,
        idempotencyKey,
      },
      "message.scheduled",
    );
  } catch (cause) {
    if (!isUniqueViolation(cause)) throw cause;

    // A previous tick created it and crashed before advancing. Adopt the row
    // and carry on — the conflict is the answer, not a failure.
    const existing = await data.messages.findFirst({
      where: (t) => eq(t.idempotencyKey, idempotencyKey),
    });
    if (!existing) throw cause;
    return existing;
  }
}

async function park(data: ScopedDb, enrollmentId: string, until: Date): Promise<void> {
  await data.enrollments.update(enrollmentId, { nextRunAt: until }, "enrollment.parked");
}

async function complete(
  data: ScopedDb,
  enrollment: Enrollment,
  campaignName: string,
  now: Date,
): Promise<void> {
  await data.enrollments.update(
    enrollment.id,
    { status: "completed", nextRunAt: null, completedAt: now },
    "enrollment.completed",
  );

  await data.activities.insert(
    {
      leadId: enrollment.leadId,
      actor: "system",
      type: "sequence_completed",
      summary: `${campaignName} — every step sent, no reply.`,
      metadata: { enrollmentId: enrollment.id, campaignId: enrollment.campaignId },
    },
    "enrollment.completed",
  );
}

async function completeWithNote(
  data: ScopedDb,
  enrollment: Enrollment,
  now: Date,
  note: string,
): Promise<void> {
  await data.enrollments.update(
    enrollment.id,
    { status: "completed", nextRunAt: null, completedAt: now },
    "enrollment.completed",
  );

  await data.activities.insert(
    {
      leadId: enrollment.leadId,
      actor: "system",
      type: "sequence_completed",
      summary: `Sequence ended — ${note}`,
      metadata: { enrollmentId: enrollment.id, campaignId: enrollment.campaignId },
    },
    "enrollment.completed",
  );
}

/**
 * Halts the enrollment and raises a task.
 *
 * Paused rather than stopped: everything that lands here is fixable — a broken
 * template, a disconnected mailbox, a thin brief — and the operator should be
 * able to resume the sequence where it stood rather than re-enrol.
 */
async function pause(
  data: ScopedDb,
  enrollment: Enrollment,
  now: Date,
  reason: string,
): Promise<void> {
  await data.enrollments.update(
    enrollment.id,
    { status: "paused", nextRunAt: null },
    "enrollment.paused",
  );

  await data.tasks.insert(
    {
      leadId: enrollment.leadId,
      type: "sequence_paused",
      title: `Sequence paused — ${reason}`,
      dueAt: now,
    },
    "task.sequence_paused",
  );

  await data.activities.insert(
    {
      leadId: enrollment.leadId,
      actor: "system",
      type: "sequence_paused",
      summary: `Sequence paused — ${reason}`,
      metadata: { enrollmentId: enrollment.id, campaignId: enrollment.campaignId },
    },
    "enrollment.paused",
  );
}

/** Terminal reasons, mapped onto §4's enrollment statuses. */
const STOP_STATUS: Partial<
  Record<
    SkipReason,
    "stopped_replied" | "stopped_bounced" | "stopped_unsubscribed" | "stopped_manual"
  >
> = {
  replied: "stopped_replied",
  bounced: "stopped_bounced",
  suppressed: "stopped_unsubscribed",
  do_not_contact: "stopped_manual",
  no_email: "stopped_manual",
};

async function stop(
  data: ScopedDb,
  enrollment: Enrollment,
  now: Date,
  reason: SkipReason | null,
  summary: string,
): Promise<void> {
  await data.enrollments.update(
    enrollment.id,
    {
      status: (reason && STOP_STATUS[reason]) ?? "stopped_manual",
      nextRunAt: null,
      completedAt: now,
    },
    "enrollment.stopped",
  );

  await data.activities.insert(
    {
      leadId: enrollment.leadId,
      actor: "system",
      type: "sequence_stopped",
      summary: `Sequence stopped — ${summary}`,
      metadata: {
        enrollmentId: enrollment.id,
        campaignId: enrollment.campaignId,
        skipReason: reason,
      },
    },
    "enrollment.stopped",
  );
}

/**
 * Pauses an enrollment whose previous step has sat un-terminal for too long.
 *
 * Without this, a weekend-long outage leaves enrollments rechecking hourly for
 * ever. With it, the operator finds one task on Monday saying which step is
 * stuck and why.
 */
async function guardStall(
  data: ScopedDb,
  enrollment: Enrollment,
  previous: StepMessage,
  now: Date,
  campaignName: string,
): Promise<AdvanceOutcome | null> {
  const age = now.getTime() - previous.updatedAt.getTime();
  if (age < STALL_LIMIT_MS) return null;

  const reason = `${campaignName} — step ${previous.stepIndexLabel} has been ${previous.status} for ${Math.floor(age / 3_600_000)} hours.`;
  await pause(data, enrollment, now, reason);
  return { kind: "paused", reason };
}

/* -------------------------------------------------------------------------
 * Reads
 * ---------------------------------------------------------------------- */

interface StepMessage {
  id: string;
  status: "draft" | "queued" | "scheduled" | "sent" | "failed" | "skipped";
  skipReason: SkipReason | null;
  sentAt: Date | null;
  updatedAt: Date;
  error: string | null;
  stepIndexLabel: number;
}

/** The message a given step produced, found by its idempotency key. */
async function findStepMessage(
  data: ScopedDb,
  enrollmentId: string,
  stepIndex: number,
): Promise<StepMessage | null> {
  const row = await data.messages.findFirst({
    where: (t) => eq(t.idempotencyKey, `${enrollmentId}:${stepIndex}`),
  });
  if (!row) return null;

  return {
    id: row.id,
    status: row.status,
    skipReason: row.skipReason,
    sentAt: row.sentAt,
    updatedAt: row.updatedAt,
    error: row.error,
    stepIndexLabel: stepIndex + 1,
  };
}

async function loadMailboxWindow(
  data: ScopedDb,
  campaignMailboxId: string | null,
): Promise<{
  timezone: string;
  sendingDays: readonly number[];
  windowStart: number;
  windowEnd: number;
} | null> {
  const mailbox = campaignMailboxId
    ? await data.mailboxes.findById(campaignMailboxId)
    : await onlyMailbox(data);

  if (!mailbox) return null;
  return {
    timezone: mailbox.timezone,
    sendingDays: mailbox.sendingDays,
    windowStart: mailbox.windowStart,
    windowEnd: mailbox.windowEnd,
  };
}

/**
 * The workspace's single mailbox, or nothing.
 *
 * Mirrors `resolveSendingMailbox`: with two connected mailboxes and no campaign
 * choice, guessing would mean the tick scheduling against one mailbox's hours
 * while the send used the other's.
 */
async function onlyMailbox(data: ScopedDb): Promise<TenantRow<"mailboxes"> | null> {
  const connected = await data.mailboxes.findMany({ limit: 2 });
  return connected.length === 1 ? (connected[0] ?? null) : null;
}

/** `at`, moved forward to the next moment the window is open. */
function withinWindow(window: SendingWindow | null, at: Date): Date {
  if (!window) return at;
  return nextWindowOpening(window, at) ?? at;
}
