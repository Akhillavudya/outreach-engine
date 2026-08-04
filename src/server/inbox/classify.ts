import { z } from "zod";

import { getActivePrompt, promptVariables, renderTemplate } from "@/server/ai/prompts";
import { stripCodeFence } from "@/server/ai/output";
import { costUsd, createLlmProvider, type LlmProvider } from "@/server/clients/llm";
import type { ReplyIntent } from "@/server/db/enums";
import type { ScopedDb } from "@/server/db/scoped";

import { applyIntent, type ApplyResult } from "./apply";

/**
 * `reply.classify` — `PLAN.md` §5: "Claude classifies intent + confidence.
 * Update lead stage, stop enrolments if `stopOnReply`, create a follow-up task
 * for the operator."
 *
 * This file is only the *model* half. Automatic mail never reaches it —
 * `sync.ts` decides out-of-office and auto-reply from RFC 3834 headers and
 * applies the consequence directly, because that answer is free, certain, and
 * arrives on a large fraction of a week's replies. What is left here is the
 * genuinely ambiguous question: a human wrote back, and what did they mean.
 *
 * The consequences live in `apply.ts`, shared with the header path and with the
 * operator's correction. This file's whole job is to turn words into an intent
 * and a confidence.
 *
 * Follows §6's rules even though §6 is about personalisation: the prompt is
 * loaded from `aiPrompts` by name and active version rather than inlined, the
 * output is Zod-parsed with one repair retry, and every generation is logged to
 * `aiGenerations` with its token counts and cost.
 */

/** The prompt name, seeded by `scripts/seed-prompt.ts`. */
export const CLASSIFY_PROMPT = "reply.classify";

const INTENTS = [
  "positive",
  "interested_later",
  "neutral",
  "objection",
  "not_interested",
  "out_of_office",
  "unsubscribe_request",
  "wrong_person",
  "auto_reply",
] as const satisfies readonly ReplyIntent[];

/**
 * The contract the model's reply has to satisfy.
 *
 * Tolerant in two places on purpose, both of which cost nothing and each of
 * which would otherwise burn a whole repair round trip: a confidence returned
 * as `"0.9"` or as `90` is understood, and `reason`/`rationale` are accepted as
 * synonyms for `reasoning`.
 */
const rawClassificationSchema = z
  .object({
    intent: z.enum(INTENTS),
    confidence: z.union([z.number(), z.string()]),
    reasoning: z.string().optional(),
    reason: z.string().optional(),
    rationale: z.string().optional(),
  })
  .transform((value, ctx) => {
    const raw =
      typeof value.confidence === "string" ? Number(value.confidence) : value.confidence;
    if (!Number.isFinite(raw)) {
      ctx.addIssue({
        code: "custom",
        message: "confidence is not a number",
        path: ["confidence"],
      });
      return z.NEVER;
    }

    // Models answer this as a probability or as a percentage, and both are
    // reasonable readings of "confidence". Normalised rather than rejected.
    const normalised = raw > 1 ? raw / 100 : raw;
    if (normalised < 0 || normalised > 1) {
      ctx.addIssue({
        code: "custom",
        message: "confidence must be between 0 and 1",
        path: ["confidence"],
      });
      return z.NEVER;
    }

    const reasoning = (value.reasoning ?? value.reason ?? value.rationale ?? "").trim();

    return {
      intent: value.intent,
      confidence: normalised,
      reasoning: reasoning.length > 0 ? reasoning : null,
    };
  });

export type Classification = z.infer<typeof rawClassificationSchema>;

export type ParseOutcome =
  { ok: true; output: Classification } | { ok: false; reason: string };

export function parseClassification(text: string): ParseOutcome {
  let json: unknown;
  try {
    json = JSON.parse(stripCodeFence(text));
  } catch (cause) {
    return {
      ok: false,
      reason: `the reply was not valid JSON (${cause instanceof Error ? cause.message : "unparseable"})`,
    };
  }

  const parsed = rawClassificationSchema.safeParse(json);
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

export function classifyRepairInstruction(reason: string, previous: string): string {
  return [
    "Your previous reply could not be parsed:",
    reason,
    "",
    "Here is what you sent:",
    previous,
    "",
    `Reply again with ONLY the JSON object — no prose, no markdown fences. It must have exactly these keys: "intent" (one of ${INTENTS.join(", ")}), "confidence" (a number between 0 and 1), "reasoning" (one short sentence).`,
  ].join("\n");
}

/* -------------------------------------------------------------------------
 * The job
 * ---------------------------------------------------------------------- */

export class ClassificationError extends Error {
  constructor(
    message: string,
    readonly kind: "reply_not_found" | "prompt_not_found" | "unparseable",
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "ClassificationError";
  }
}

export interface ClassifyOptions {
  now?: Date;
  /** Injected in tests. Defaults to the provider named by `LLM_PROVIDER`. */
  provider?: LlmProvider;
  signal?: AbortSignal;
  /** Re-classify a reply that already has an intent. Off by default. */
  force?: boolean;
}

export type ClassifyResult =
  | {
      kind: "classified";
      replyId: string;
      leadId: string;
      /** The `aiGenerations` row a later correction marks as edited. */
      generationId: string;
      classification: Classification;
      applied: ApplyResult;
      usage: {
        inputTokens: number;
        outputTokens: number;
        costUsd: string;
        model: string;
        latencyMs: number;
      };
      repaired: boolean;
    }
  /** Another pass got there first. §0 rule 7's guard for this job. */
  | { kind: "already_classified"; replyId: string };

export async function classifyReply(
  data: ScopedDb,
  replyId: string,
  options: ClassifyOptions = {},
): Promise<ClassifyResult> {
  const now = options.now ?? new Date();

  const reply = await data.replies.findById(replyId);
  if (!reply) {
    throw new ClassificationError("That reply no longer exists.", "reply_not_found");
  }

  // A redelivered job must not spend a second model call — or, worse, stop a
  // sequence twice and raise a duplicate task.
  if (reply.classifiedAt !== null && !options.force) {
    return { kind: "already_classified", replyId };
  }

  const prompt = await getActivePrompt(data, CLASSIFY_PROMPT);
  const provider = options.provider ?? createLlmProvider();

  const lead = await data.leads.findById(reply.leadId);
  const company = lead?.companyId ? await data.companies.findById(lead.companyId) : null;

  const userMessage = renderTemplate(prompt.userTemplate, promptVariables(prompt), {
    firstName: lead?.firstName ?? "",
    company: company?.name ?? "",
    // The subject is the strongest single hint for several intents and costs
    // almost nothing to include.
    subject: (await threadSubject(data, reply.threadId)) ?? "",
    reply: reply.bodyText ?? reply.snippet ?? "",
  });

  let inputTokens = 0;
  let outputTokens = 0;
  let latencyMs = 0;
  let model = provider.model;
  let repaired = false;

  const first = await provider.complete({
    system: prompt.systemPrompt,
    user: userMessage,
    ...(options.signal ? { signal: options.signal } : {}),
  });

  inputTokens += first.inputTokens;
  outputTokens += first.outputTokens;
  latencyMs += first.latencyMs;
  model = first.model;

  let parsed = parseClassification(first.text);

  if (!parsed.ok) {
    repaired = true;
    const retry = await provider.complete({
      system: prompt.systemPrompt,
      user: `${userMessage}\n\n---\n\n${classifyRepairInstruction(parsed.reason, first.text)}`,
      ...(options.signal ? { signal: options.signal } : {}),
    });

    inputTokens += retry.inputTokens;
    outputTokens += retry.outputTokens;
    latencyMs += retry.latencyMs;
    model = retry.model;

    const second = parseClassification(retry.text);
    if (!second.ok) {
      // The tokens are logged even though the answer is unusable — they were
      // still spent, and §6's cost dashboard must not understate spend.
      await logFailure(data, {
        leadId: reply.leadId,
        promptId: prompt.id,
        model,
        inputTokens,
        outputTokens,
        latencyMs,
        reason: second.reason,
      });

      throw new ClassificationError(
        `The classifier's reply could not be parsed after a repair attempt: ${second.reason}`,
        "unparseable",
      );
    }
    parsed = second;
  }

  const cost = costUsd(model, inputTokens, outputTokens);

  const generation = await data.aiGenerations.insert(
    {
      leadId: reply.leadId,
      promptId: prompt.id,
      model,
      inputTokens,
      outputTokens,
      costUsd: cost,
      latencyMs,
      output: { ...parsed.output, replyId: reply.id, repaired },
      // Left null rather than true: §8 Phase 7 logs the operator's *corrections*
      // as training signal, and `accepted` is where that lands. A classification
      // nobody has looked at yet is neither accepted nor rejected.
      accepted: null,
      edited: null,
    },
    "ai_generation.classify",
  );

  const applied = await applyIntent(data, {
    reply,
    intent: parsed.output.intent,
    confidence: parsed.output.confidence,
    reasoning: parsed.output.reasoning,
    source: "model",
    now,
  });

  return {
    kind: "classified",
    replyId: reply.id,
    leadId: reply.leadId,
    generationId: generation.id,
    classification: parsed.output,
    applied,
    usage: { inputTokens, outputTokens, costUsd: cost, model, latencyMs },
    repaired,
  };
}

async function threadSubject(
  data: ScopedDb,
  threadId: string | null,
): Promise<string | null> {
  if (!threadId) return null;
  const thread = await data.threads.findById(threadId);
  return thread?.subject ?? null;
}

async function logFailure(
  data: ScopedDb,
  input: {
    leadId: string;
    promptId: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    latencyMs: number;
    reason: string;
  },
): Promise<void> {
  await data.aiGenerations.insert(
    {
      leadId: input.leadId,
      promptId: input.promptId,
      model: input.model,
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      costUsd: costUsd(input.model, input.inputTokens, input.outputTokens),
      latencyMs: input.latencyMs,
      output: { error: input.reason },
      accepted: false,
    },
    "ai_generation.failed",
  );
}
