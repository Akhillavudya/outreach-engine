import type { LeadStage, ReplyIntent } from "@/server/db/enums";

/**
 * What each reply intent means for the lead and their sequences.
 *
 * `PLAN.md` §5 `reply.classify`: "Update lead stage, stop enrolments if
 * `stopOnReply`, create a follow-up task for the operator. Auto-replies and
 * out-of-office **do not** count as replies in analytics and **do not** stop
 * the sequence — they reschedule it."
 *
 * This is a **table, not a chain of ifs**, and it lives on its own away from
 * the model call for one reason: it is the part of `reply.classify` that can be
 * proved. The classifier's judgement is a language model's opinion and cannot
 * be unit-tested; what happens to a lead once that opinion exists is a total
 * function over nine enum values, and a test can walk all nine. §8 Phase 7's
 * Definition of Done is two rows of this table.
 */

export type SequenceEffect =
  /** Every pending step cancelled, honouring each campaign's `stopOnReply`. */
  | "stop"
  /** Suppressed and stopped unconditionally — no campaign flag overrides it. */
  | "unsubscribe"
  /** Left running, pushed back. The out-of-office rule. */
  | "reschedule";

export interface IntentPolicy {
  effect: SequenceEffect;
  /**
   * Where the lead lands, or `null` to leave the stage alone.
   *
   * Only ever moved *forward*: `applyIntent` refuses to pull a lead back from a
   * stage they earned, which is the same conservatism `advanceStageToReplied`
   * already applies in `campaigns/stop.ts`.
   */
  stage: LeadStage | null;
  /** Raise a task for the operator. */
  task: string | null;
  /**
   * Whether this counts as a reply in Phase 9's numbers.
   *
   * §5 is explicit that automatic mail must not, and the metric this whole
   * product optimises is "positive replies per week" (§1) — a funnel inflated
   * by vacation responders would make a bad week look like a good one.
   */
  countsAsReply: boolean;
}

export const INTENT_POLICY: Record<ReplyIntent, IntentPolicy> = {
  positive: {
    effect: "stop",
    stage: "positive",
    task: "Reply — they want to talk",
    countsAsReply: true,
  },
  interested_later: {
    effect: "stop",
    stage: "replied",
    task: "Follow up later — interested, but not now",
    countsAsReply: true,
  },
  neutral: {
    effect: "stop",
    stage: "replied",
    task: "Read the reply and decide what to do",
    countsAsReply: true,
  },
  objection: {
    effect: "stop",
    stage: "replied",
    task: "Answer their objection",
    countsAsReply: true,
  },
  not_interested: {
    // Stopped, but not suppressed. "No thanks" is not "never contact me again",
    // and §3.2 keeps the suppression list for people who actually asked.
    effect: "stop",
    stage: "lost",
    task: null,
    countsAsReply: true,
  },
  wrong_person: {
    effect: "stop",
    stage: "replied",
    task: "Wrong person — find the right contact at this company",
    countsAsReply: true,
  },
  unsubscribe_request: {
    // §3.2: "an unsubscribe request in a reply is honoured the same as clicking
    // the link." Not negotiable by any campaign setting.
    effect: "unsubscribe",
    stage: "unsubscribed",
    task: null,
    countsAsReply: true,
  },
  out_of_office: {
    effect: "reschedule",
    stage: null,
    task: null,
    countsAsReply: false,
  },
  auto_reply: {
    effect: "reschedule",
    stage: null,
    task: null,
    countsAsReply: false,
  },
};

/**
 * Stages a classification may move a lead *out of*.
 *
 * A lead at `meeting_scheduled` who sends a neutral note has not gone
 * backwards, and a classifier is not entitled to undo something that already
 * happened. Everything from `replied` onward is either the same rank or better.
 */
const ADVANCEABLE = new Set<LeadStage>([
  "new",
  "researching",
  "ready",
  "contacted",
  "opened",
  "replied",
]);

/**
 * The stage to write, or `null` to leave it.
 *
 * @param current The lead's stage right now.
 */
export function nextStage(current: string, intent: ReplyIntent): LeadStage | null {
  const target = INTENT_POLICY[intent].stage;
  if (target === null || target === current) return null;

  // `unsubscribed` is the exception: someone asking to be left alone overrides
  // every stage, including `won`. Nothing else does.
  if (target === "unsubscribed") return target;

  if (!ADVANCEABLE.has(current as LeadStage)) return null;
  // `replied` would be a step backwards for a lead already at `positive`.
  if (current === "replied" && target === "replied") return null;

  return target;
}

/**
 * The default pause before a rescheduled sequence tries again.
 *
 * Three working days is long enough that a short absence has ended and short
 * enough that a warm thread does not go cold. Overridden whenever the responder
 * actually names a return date — see `parseReturnDate` in `./parse.ts`.
 */
export const AUTO_REPLY_DELAY_DAYS = 3;

/**
 * Below this, the classification is shown but not acted on beyond `replied`.
 *
 * A model that is unsure is right often enough to be worth reading and wrong
 * often enough that moving a lead to `lost` on its say-so would quietly delete
 * prospects. The operator confirms instead, via a task.
 */
export const CONFIDENCE_FLOOR = 0.6;
