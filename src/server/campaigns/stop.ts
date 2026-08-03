import { and, eq, inArray } from "drizzle-orm";

import type { SkipReason } from "@/server/db/enums";
import type { ScopedDb } from "@/server/db/scoped";

/**
 * Stopping a lead's sequences — `PLAN.md` §3.3:
 *
 * "**Stop-on-reply** is on by default and cancels every pending step for that
 * lead across all campaigns, not just the current one."
 *
 * The absence of a campaign filter below is therefore the feature, not an
 * oversight. A prospect who replies to Tuesday's email has not agreed to keep
 * receiving Thursday's from a different sequence, and nothing looks less like a
 * human than answering someone and being pitched again three days later.
 *
 * Two things this does that the Phase 5 implementation it replaces did not:
 *
 *  - **Cancels pending message rows**, not just enrolments. An already-rendered
 *    follow-up sitting in `scheduled` is dispatched by its own job, and stopping
 *    the enrolment does not touch it. Without this half, §3.3's guarantee is
 *    false in exactly the case it exists for.
 *  - **Reads `stopOnReply` from each enrolment's own campaign.** That is how the
 *    per-campaign flag (§4) and the cross-campaign requirement (§3.3) coexist: a
 *    reply stops every campaign that asked to be stopped, whichever campaign the
 *    reply arrived in.
 *
 * One race is documented rather than fixed: a message already past
 * `claimMessageForSend` (status `queued`) is inside a Gmail call and still
 * delivers. Closing it would mean holding a row lock across a network call,
 * which `DECISIONS.md` D22 forbids. `deliver()` writes `sent` last, so the row
 * ends up describing what actually happened.
 */

export type StopReason = "replied" | "bounced" | "unsubscribed" | "manual";

export interface StopResult {
  enrollmentsStopped: number;
  /** Pending message rows moved to `skipped`. */
  messagesCancelled: number;
  /** How many distinct campaigns were touched — for the timeline sentence. */
  campaignsAffected: number;
  /** Enrolments left running because their campaign has `stopOnReply` off. */
  enrollmentsKept: number;
}

export interface StopOptions {
  now?: Date;
  /**
   * Honour each campaign's `stopOnReply` flag. Set on the reply path only —
   * an unsubscribe, a bounce or an operator's decision are not negotiable, and
   * no per-campaign setting may override them.
   */
  respectCampaignFlag?: boolean;
  /** Written into the activity's metadata. */
  context?: Record<string, unknown>;
  /**
   * Write the timeline entry. `recordUnsubscribe` sets this false because it
   * writes a fuller one of its own and two rows would say the same thing twice.
   */
  writeActivity?: boolean;
}

/** Only enrolments still running are touched — see {@link stopEnrollments}. */
const RUNNING = ["active", "paused"] as const;

/** Message states that have not yet reached the recipient. */
const PENDING = ["draft", "scheduled", "queued"] as const;

const ENROLLMENT_STATUS = {
  replied: "stopped_replied",
  bounced: "stopped_bounced",
  unsubscribed: "stopped_unsubscribed",
  manual: "stopped_manual",
} as const;

/**
 * Why the cancelled message rows say they were cancelled.
 *
 * `replied` and `bounced` are new in migration 0005 precisely so this is not a
 * lie: reusing `do_not_contact` would misattribute the stop, and a null
 * `skipReason` is indistinguishable from a bug. Phase 9's step-level
 * attribution depends on telling "cancelled because we won" apart from
 * "cancelled because the address is dead".
 */
const MESSAGE_SKIP_REASON: Record<StopReason, SkipReason> = {
  replied: "replied",
  bounced: "bounced",
  unsubscribed: "suppressed",
  manual: "operator_skipped",
};

const ACTIVITY_TYPE: Record<StopReason, string> = {
  replied: "reply_stopped_sequence",
  bounced: "bounce_stopped_sequence",
  unsubscribed: "unsubscribe_stopped_sequence",
  manual: "sequence_stopped",
};

/**
 * Stops every running enrolment for a lead and cancels their pending steps.
 *
 * Only `active` and `paused` enrolments are touched. An enrolment already in
 * `stopped_replied` ended for a better reason, and overwriting it would lose
 * why the sequence actually stopped — which is the number Phase 9 reports on.
 */
export async function stopEnrollments(
  data: ScopedDb,
  leadId: string,
  reason: StopReason,
  options: StopOptions = {},
): Promise<StopResult> {
  const now = options.now ?? new Date();
  const writeActivity = options.writeActivity ?? true;

  return data.transaction(async (tx) => {
    const running = await tx.enrollments.findMany({
      where: (t) => and(eq(t.leadId, leadId), inArray(t.status, [...RUNNING])),
    });

    const stopped: string[] = [];
    const campaigns = new Set<string>();
    let kept = 0;

    for (const enrollment of running) {
      if (options.respectCampaignFlag) {
        // Read from *this* enrolment's campaign, not from wherever the reply
        // landed. §3.3 crosses campaigns; §4's flag is still per campaign.
        const campaign = await tx.campaigns.findById(enrollment.campaignId);
        if (campaign && !campaign.stopOnReply) {
          kept += 1;
          continue;
        }
      }

      await tx.enrollments.update(
        enrollment.id,
        {
          status: ENROLLMENT_STATUS[reason],
          nextRunAt: null,
          completedAt: now,
        },
        `enrollment.${ENROLLMENT_STATUS[reason]}`,
      );

      stopped.push(enrollment.id);
      campaigns.add(enrollment.campaignId);
    }

    const messagesCancelled = await cancelPendingSteps(tx, {
      leadId,
      enrollmentIds: stopped,
      reason,
    });

    const result: StopResult = {
      enrollmentsStopped: stopped.length,
      messagesCancelled,
      campaignsAffected: campaigns.size,
      enrollmentsKept: kept,
    };

    // One entry per lead, not one per enrolment: §7's timeline answers "what is
    // going on with this person", and four near-identical rows would bury the
    // reply that caused them.
    if (writeActivity && (stopped.length > 0 || messagesCancelled > 0)) {
      await tx.activities.insert(
        {
          leadId,
          actor: "system",
          type: ACTIVITY_TYPE[reason],
          summary: summarise(reason, result),
          metadata: { ...(options.context ?? {}), ...result },
        },
        `enrollment.${ENROLLMENT_STATUS[reason]}`,
      );
    }

    return result;
  });
}

/**
 * Moves this lead's un-sent outbound messages to `skipped`.
 *
 * Scoped to the enrolments just stopped: a one-off message the operator wrote
 * by hand is theirs to send or not, and cancelling it would be this function
 * overruling a person.
 */
export async function cancelPendingSteps(
  data: ScopedDb,
  input: {
    leadId: string;
    enrollmentIds: readonly string[];
    reason: StopReason;
  },
): Promise<number> {
  const summary = cancellationNote(input.reason);

  if (input.enrollmentIds.length === 0) return 0;

  const pending = await data.messages.findMany({
    where: (t) =>
      and(
        eq(t.leadId, input.leadId),
        eq(t.direction, "outbound"),
        inArray(t.status, [...PENDING]),
        inArray(t.enrollmentId, [...input.enrollmentIds]),
      ),
  });

  for (const message of pending) {
    await data.messages.update(
      message.id,
      {
        status: "skipped",
        skipReason: MESSAGE_SKIP_REASON[input.reason],
        error: summary,
      },
      "message.cancelled",
    );
  }

  return pending.length;
}

function cancellationNote(reason: StopReason): string {
  switch (reason) {
    case "replied":
      return "Cancelled — the lead replied.";
    case "bounced":
      return "Cancelled — the address bounced.";
    case "unsubscribed":
      return "Cancelled — the lead unsubscribed.";
    case "manual":
      return "Cancelled by the operator.";
  }
}

function summarise(reason: StopReason, result: StopResult): string {
  const steps = `${result.messagesCancelled} pending ${result.messagesCancelled === 1 ? "step" : "steps"} cancelled`;
  const across = `across ${result.campaignsAffected} ${result.campaignsAffected === 1 ? "campaign" : "campaigns"}`;
  const kept =
    result.enrollmentsKept > 0
      ? ` ${result.enrollmentsKept} left running (stop-on-reply is off for ${result.enrollmentsKept === 1 ? "that campaign" : "those campaigns"}).`
      : "";

  switch (reason) {
    case "replied":
      return `Reply received — ${steps} ${across}.${kept}`;
    case "bounced":
      return `Address bounced — ${steps} ${across}.`;
    case "unsubscribed":
      return `Unsubscribed — ${steps} ${across}.`;
    case "manual":
      return `Stopped by the operator — ${steps} ${across}.`;
  }
}

/* -------------------------------------------------------------------------
 * The Phase 7 seam
 * ---------------------------------------------------------------------- */

export interface ReplyContext {
  messageId?: string;
  threadId?: string;
  replyId?: string;
  now?: Date;
}

/**
 * A reply arrived and it is one that should stop the sequence.
 *
 * TODO(phase-7): `reply.classify` calls this once it has decided the intent.
 *
 * It takes **no intent argument on purpose**. §5 requires out-of-office and
 * auto-replies to *reschedule* rather than stop, and that judgement belongs to
 * the classifier, which has the model's output in front of it. By the time
 * control reaches here the decision is made, so there is nothing left to weigh
 * — which is also what keeps this function honest under Phase 6's own test,
 * where the "classifier" is a line in an integration test.
 */
export async function stopOnReply(
  data: ScopedDb,
  leadId: string,
  context: ReplyContext = {},
): Promise<StopResult> {
  const now = context.now ?? new Date();

  const result = await stopEnrollments(data, leadId, "replied", {
    now,
    // The only caller that passes this. §4's per-campaign flag is honoured
    // here and nowhere else.
    respectCampaignFlag: true,
    context: {
      ...(context.messageId ? { messageId: context.messageId } : {}),
      ...(context.threadId ? { threadId: context.threadId } : {}),
      ...(context.replyId ? { replyId: context.replyId } : {}),
    },
  });

  await advanceStageToReplied(data, leadId);
  return result;
}

/** Stages that a reply moves forward. Later ones were earned and are kept. */
const PRE_REPLY_STAGES = new Set(["new", "researching", "ready", "contacted", "opened"]);

/**
 * Moves the lead to `replied`.
 *
 * Deliberately conservative: a lead already at `positive` or
 * `meeting_scheduled` has replied *and* something better happened, and pulling
 * them back to `replied` would undo a stage the operator earned. Phase 7's
 * classifier refines `replied` into `positive`/`not_interested`; this only
 * guarantees the timeline is never behind reality.
 */
async function advanceStageToReplied(data: ScopedDb, leadId: string): Promise<void> {
  const lead = await data.leads.findById(leadId);
  if (!lead || !PRE_REPLY_STAGES.has(lead.stage)) return;

  await data.leads.update(leadId, { stage: "replied" }, "lead.replied");
}

/**
 * A hard bounce or a DSN was detected for this lead's address.
 *
 * TODO(phase-7): `mailbox.sync` calls this from bounce detection, alongside the
 * suppression write §3.2 requires ("Hard bounce → immediate suppression + stop
 * all enrolments"). Suppression is that job's half; this is the enrolment half.
 *
 * Not conditional on any campaign flag: nothing legitimises continuing to send
 * to an address the receiving server has rejected.
 */
export async function stopOnBounce(
  data: ScopedDb,
  leadId: string,
  context: { messageId?: string; now?: Date } = {},
): Promise<StopResult> {
  const result = await stopEnrollments(data, leadId, "bounced", {
    ...(context.now ? { now: context.now } : {}),
    context: context.messageId ? { messageId: context.messageId } : {},
  });

  const lead = await data.leads.findById(leadId);
  if (lead && lead.stage !== "bounced") {
    await data.leads.update(leadId, { stage: "bounced" }, "lead.bounced");
  }

  return result;
}
