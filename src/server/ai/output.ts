import { z } from "zod";

/**
 * The contract the model's reply has to satisfy — `PLAN.md` §6: "Returns
 * structured JSON: `{ subject, body, personalisationHook, confidence,
 * missingContext[] }`. Parse with Zod; on parse failure, retry once with a
 * repair instruction, then fail the job."
 *
 * This is a superset of what the operator's prompt spec asks the model for.
 * See `DECISIONS.md` D19: their `reason_if_low` is accepted and folded into
 * `missingContext`, because the review queue needs a *list* to show beside the
 * notes box, and `personalisationHook` is what lets 200 drafts be scanned
 * without opening each one.
 */

export const generationConfidence = z.enum(["high", "low"]);

/**
 * Strips a markdown fence if the model wrapped its object in one.
 *
 * Not leniency for its own sake: a fenced object is a *correct* answer wrapped
 * in a presentation habit, and spending a second model call to ask for the same
 * JSON without backticks costs real tokens and real seconds to fix something
 * this line fixes for free. Genuine malformation still falls through to the
 * repair retry.
 */
export function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/.exec(trimmed);
  return (fenced?.[1] ?? trimmed).trim();
}

/**
 * Accepts the operator's field names as well as §6's.
 *
 * `reason_if_low` is a single sentence; `missingContext` is a list. Coercing
 * the first into the second here means the prompt can be written either way
 * without the parser becoming a second place that has to be kept in step.
 */
const rawOutputSchema = z
  .object({
    subject: z.string().min(1, "the model returned an empty subject"),
    body: z.string().min(1, "the model returned an empty body"),
    personalisationHook: z.string().optional(),
    confidence: generationConfidence,
    missingContext: z.array(z.string()).optional(),
    reason_if_low: z.string().optional(),
  })
  .transform((value) => ({
    subject: value.subject.trim(),
    body: value.body.trim(),
    personalisationHook: value.personalisationHook?.trim() ?? "",
    confidence: value.confidence,
    missingContext: [
      ...(value.missingContext ?? []),
      ...(value.reason_if_low ? [value.reason_if_low] : []),
    ]
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0),
  }));

export type GenerationOutput = z.infer<typeof rawOutputSchema>;

export type ParseOutcome =
  | { ok: true; output: GenerationOutput }
  | { ok: false; reason: string };

/**
 * Parses one model reply.
 *
 * @returns A result rather than a throw, because the caller's next move
 *   (a repair retry) is ordinary control flow, not an exception.
 */
export function parseGenerationOutput(text: string): ParseOutcome {
  let json: unknown;
  try {
    json = JSON.parse(stripCodeFence(text));
  } catch (cause) {
    return {
      ok: false,
      reason: `the reply was not valid JSON (${cause instanceof Error ? cause.message : "unparseable"})`,
    };
  }

  const parsed = rawOutputSchema.safeParse(json);
  if (!parsed.success) {
    return {
      ok: false,
      reason: parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; "),
    };
  }

  return { ok: true, output: parsed.data };
}

/**
 * The follow-up sent after a parse failure.
 *
 * Quotes the actual complaint rather than restating the schema in the
 * abstract — a model told "missingContext: expected array, received string"
 * fixes that field, whereas one told "return valid JSON" often returns the same
 * object again.
 */
export function repairInstruction(reason: string, previous: string): string {
  return [
    "Your previous reply could not be parsed:",
    reason,
    "",
    "Here is what you sent:",
    previous,
    "",
    'Reply again with ONLY the JSON object — no prose, no markdown fences. It must have exactly these keys: "subject" (string), "body" (string), "personalisationHook" (string), "confidence" ("high" or "low"), "missingContext" (array of strings, empty when confidence is high).',
  ].join("\n");
}
