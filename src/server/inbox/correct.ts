import { desc, sql } from "drizzle-orm";

import type { ReplyIntent } from "@/server/db/enums";
import type { ScopedDb } from "@/server/db/scoped";

import { applyIntent, readable } from "./apply";
import { INTENT_POLICY } from "./intents";

/**
 * Correcting a classification — `PLAN.md` §8 Phase 7: "the AI's classification
 * visible and correctable — corrections are logged as training signal."
 *
 * Deliberately free of Next.js, like `personalise.ts` and `tick.ts`: no
 * `"use server"`, no session lookup. `src/server/inbox/actions.ts` authenticates
 * and delegates here, and the integration tests call this directly — which they
 * could not do if the only entry point required a browser session.
 *
 * ## A correction is applied, not just filed
 *
 * Relabelling a reply as an unsubscribe request suppresses the address, exactly
 * as the classifier doing so would have. It runs through the same `applyIntent`
 * for that reason: a correction that took a different path could behave
 * differently from a first-time label, and the operator would have no way to
 * predict which one they were getting.
 *
 * ## But it never un-stops a sequence
 *
 * There is no inverse. Re-labelling a reply from `positive` to `auto_reply`
 * does not resume the sequence, because resuming means sending a stranger
 * another cold email on the strength of a dropdown. The lead can be re-enrolled
 * deliberately, which is a decision rather than a side effect.
 */

export type CorrectionResult =
  | { kind: "unchanged" }
  | {
      kind: "corrected";
      from: ReplyIntent | null;
      to: ReplyIntent;
      /** A sentence for the operator, describing what the correction did. */
      summary: string;
    };

export class CorrectionError extends Error {
  constructor(readonly kind: "reply_not_found") {
    super("That reply no longer exists.");
    this.name = "CorrectionError";
  }
}

export async function correctReplyIntent(
  data: ScopedDb,
  input: { replyId: string; intent: ReplyIntent; now?: Date },
): Promise<CorrectionResult> {
  const reply = await data.replies.findById(input.replyId);
  if (!reply) throw new CorrectionError("reply_not_found");

  const previous = reply.intent;
  if (previous === input.intent) return { kind: "unchanged" };

  await logTrainingSignal(data, {
    replyId: reply.id,
    from: previous,
    to: input.intent,
  });

  const applied = await applyIntent(data, {
    reply,
    intent: input.intent,
    // An operator's judgement is not a probability. Recorded as certain so the
    // low-confidence hedging in `apply.ts` — which exists to second-guess a
    // model — does not second-guess a person.
    confidence: 1,
    reasoning: null,
    source: "operator",
    ...(input.now ? { now: input.now } : {}),
  });

  return {
    kind: "corrected",
    from: previous,
    to: input.intent,
    summary: describe(input.intent, applied.effect),
  };
}

/**
 * Records the correction against the classification that produced it.
 *
 * §8 requires corrections to be "logged as training signal", and that signal
 * already has a home: Phase 4 built `aiGenerations.accepted` and `.edited` to
 * track exactly this for the personalisation prompt, and §6 reads the trend to
 * decide when a prompt needs a new version. A second table for the same
 * question would split the answer in two. See `DECISIONS.md` D36.
 *
 * A reply classified from headers has no generation, and nothing is written —
 * correcting a header-detected out-of-office says something about the sender's
 * mail server, not about a prompt.
 */
async function logTrainingSignal(
  data: ScopedDb,
  input: { replyId: string; from: ReplyIntent | null; to: ReplyIntent },
): Promise<void> {
  const generation = await data.aiGenerations.findFirst({
    where: (t) => sql`${t.output} ->> 'replyId' = ${input.replyId}`,
    orderBy: (t) => desc(t.createdAt),
  });

  if (!generation) return;

  const output =
    typeof generation.output === "object" &&
    generation.output !== null &&
    !Array.isArray(generation.output)
      ? (generation.output as Record<string, unknown>)
      : {};

  await data.aiGenerations.update(
    generation.id,
    {
      accepted: false,
      edited: true,
      output: {
        ...output,
        correctedTo: input.to,
        correctedFrom: input.from,
        correctedAt: new Date().toISOString(),
      },
    },
    "ai_generation.corrected",
  );
}

function describe(intent: ReplyIntent, effect: string): string {
  const label = readable(intent);

  switch (effect) {
    case "unsubscribe":
      return `Marked as ${label}. The address is suppressed and every sequence has stopped.`;
    case "reschedule":
      return `Marked as ${label}. The sequence was pushed back rather than stopped.`;
    default:
      return INTENT_POLICY[intent].task
        ? `Marked as ${label}. A task is waiting on the Tasks screen.`
        : `Marked as ${label}.`;
  }
}
