import { rescheduleEnrollments } from "@/server/campaigns/reschedule";
import { stopOnReply } from "@/server/campaigns/stop";
import type { ReplyIntent } from "@/server/db/enums";
import type { ScopedDb } from "@/server/db/scoped";
import type { TenantRow } from "@/server/db/tenancy";
import { unsubscribeLead } from "@/server/sending/unsubscribe";

import {
  AUTO_REPLY_DELAY_DAYS,
  CONFIDENCE_FLOOR,
  INTENT_POLICY,
  nextStage,
  type SequenceEffect,
} from "./intents";
import { parseReturnDate } from "./parse";

/**
 * What happens to a lead once a reply's intent is known — `PLAN.md` §5
 * `reply.classify`: "Update lead stage, stop enrolments if `stopOnReply`,
 * create a follow-up task for the operator."
 *
 * One function, three callers: the header pre-pass in `sync.ts` (which decides
 * out-of-office without a model), the model path in `classify.ts`, and the
 * operator's correction in `actions.ts`. They must agree, because §8 Phase 7
 * makes the classification "correctable" — and a correction that took a
 * different code path from the original would let a re-labelled reply behave
 * differently from one labelled that way first time.
 *
 * ## Uncertainty resolves toward not sending
 *
 * Below {@link CONFIDENCE_FLOOR} two things change, both in the same direction:
 *
 *  - a `reschedule` becomes a **stop**. Guessing "that was just a vacation
 *    responder" and being wrong means continuing to mail someone who actually
 *    replied, which is the one failure this product exists to prevent. Guessing
 *    the other way costs a follow-up the operator can send by hand.
 *  - the stage is clamped at `replied`. Moving a lead to `lost` on a coin flip
 *    quietly deletes a prospect.
 *
 * A header-detected auto-reply carries confidence 1.0 and is unaffected — which
 * is the point of detecting it from headers rather than asking a model.
 */

export type IntentSource = "headers" | "model" | "operator";

export interface ApplyInput {
  reply: TenantRow<"replies">;
  intent: ReplyIntent;
  /** 0–1. Header-derived classifications are 1. */
  confidence: number;
  /** The model's one-sentence explanation, shown on `/inbox`. */
  reasoning: string | null;
  source: IntentSource;
  now?: Date;
}

export interface ApplyResult {
  intent: ReplyIntent;
  /** After the low-confidence adjustment — what actually happened. */
  effect: SequenceEffect;
  stage: string | null;
  enrollmentsStopped: number;
  rescheduledUntil: Date | null;
  taskCreated: boolean;
  /** True when low confidence forced a reschedule to become a stop. */
  hedged: boolean;
}

export async function applyIntent(
  data: ScopedDb,
  input: ApplyInput,
): Promise<ApplyResult> {
  const now = input.now ?? new Date();
  const { reply, intent } = input;
  const policy = INTENT_POLICY[intent];
  const uncertain = input.confidence < CONFIDENCE_FLOOR;

  const effect: SequenceEffect =
    uncertain && policy.effect === "reschedule" ? "stop" : policy.effect;
  const hedged = effect !== policy.effect;

  await data.replies.update(
    reply.id,
    {
      intent,
      // `numeric(4,3)` — a string keeps the stored precision exact.
      confidence: input.confidence.toFixed(3),
      classifiedAt: now,
    },
    input.source === "operator" ? "reply.reclassified" : "reply.classified",
  );

  // The summary *is* the model's reasoning, so `/inbox` can show it inline
  // (§7: the classification must be visible, not hidden) without a second read.
  await data.activities.insert(
    {
      leadId: reply.leadId,
      actor:
        input.source === "operator" ? "user" : input.source === "model" ? "ai" : "system",
      type: input.source === "operator" ? "reply_reclassified" : "reply_classified",
      summary: describeClassification(input, effect, hedged),
      metadata: {
        replyId: reply.id,
        intent,
        confidence: input.confidence,
        source: input.source,
        effect,
        hedged,
        countsAsReply: policy.countsAsReply,
      },
    },
    input.source === "operator" ? "reply.reclassified" : "reply.classified",
  );

  const result: ApplyResult = {
    intent,
    effect,
    stage: null,
    enrollmentsStopped: 0,
    rescheduledUntil: null,
    taskCreated: false,
    hedged,
  };

  switch (effect) {
    case "unsubscribe": {
      // §3.2: honoured exactly as a link click is, on the same code path.
      const outcome = await unsubscribeLead(data, reply.leadId, {
        source: "reply",
        ...(reply.messageId ? { messageId: reply.messageId } : {}),
        metadata: { replyId: reply.id },
      });
      result.enrollmentsStopped = outcome.enrollmentsStopped;
      // `unsubscribeLead` sets the stage itself; nothing further to write.
      return await finish(data, result, input, now, { skipStage: true });
    }

    case "stop": {
      // The Phase 6 seam. Honours each campaign's own `stopOnReply` flag and
      // crosses campaigns, per §3.3.
      const outcome = await stopOnReply(data, reply.leadId, {
        replyId: reply.id,
        ...(reply.messageId ? { messageId: reply.messageId } : {}),
        ...(reply.threadId ? { threadId: reply.threadId } : {}),
        now,
      });
      result.enrollmentsStopped = outcome.enrollmentsStopped;
      break;
    }

    case "reschedule": {
      // §5: automatic mail reschedules rather than stops. A responder that names
      // a return date sets it; otherwise three days.
      const named = parseReturnDate(reply.bodyText ?? "", now);
      const until =
        named ?? new Date(now.getTime() + AUTO_REPLY_DELAY_DAYS * 24 * 60 * 60 * 1_000);

      const outcome = await rescheduleEnrollments(data, reply.leadId, until, {
        reason:
          intent === "out_of_office"
            ? named
              ? "Out of office until they said they are back"
              : "Out of office"
            : "Automatic reply",
        metadata: { replyId: reply.id, intent, namedReturnDate: named !== null },
      });
      result.rescheduledUntil = outcome.until;
      break;
    }
  }

  return await finish(data, result, input, now, { skipStage: false });
}

/** Stage and task, which every effect except `unsubscribe` still needs. */
async function finish(
  data: ScopedDb,
  result: ApplyResult,
  input: ApplyInput,
  now: Date,
  options: { skipStage: boolean },
): Promise<ApplyResult> {
  const policy = INTENT_POLICY[input.intent];
  const uncertain = input.confidence < CONFIDENCE_FLOOR;

  if (!options.skipStage) {
    const lead = await data.leads.findById(input.reply.leadId);
    if (lead) {
      // Clamped when the model is unsure — see the module comment. `stopOnReply`
      // has usually already moved them to `replied`, which is why this can
      // resolve to "nothing to do" and simply not write.
      const target =
        uncertain && policy.stage !== null
          ? nextStage(lead.stage, "neutral")
          : nextStage(lead.stage, input.intent);

      if (target) {
        await data.leads.update(lead.id, { stage: target }, "lead.reply_classified");
        result.stage = target;
      }
    }
  }

  const title = uncertain
    ? `Check this reply — the classifier was not confident it is “${readable(input.intent)}”`
    : policy.task;

  if (title) {
    await data.tasks.insert(
      {
        leadId: input.reply.leadId,
        type: uncertain ? "confirm_reply_intent" : "reply_follow_up",
        title,
        dueAt: now,
      },
      "task.reply",
    );
    result.taskCreated = true;
  }

  return result;
}

/** `not_interested` → `not interested`, for sentences meant for a person. */
export function readable(intent: ReplyIntent): string {
  return intent.replace(/_/g, " ");
}

function describeClassification(
  input: ApplyInput,
  effect: SequenceEffect,
  hedged: boolean,
): string {
  const label = readable(input.intent);
  const percent = Math.round(input.confidence * 100);

  const head =
    input.source === "operator"
      ? `Reclassified by hand as ${label}.`
      : input.source === "headers"
        ? `Automatic mail — ${label}, from the message headers.`
        : `Classified as ${label} (${percent}% confident).`;

  const tail = hedged
    ? " Confidence was too low to treat it as automatic, so the sequence was stopped rather than rescheduled."
    : effect === "reschedule"
      ? " The sequence was pushed back, not stopped."
      : "";

  return input.reasoning ? `${head} ${input.reasoning}${tail}` : `${head}${tail}`;
}
