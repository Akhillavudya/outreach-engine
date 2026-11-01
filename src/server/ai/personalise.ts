import { desc, eq } from "drizzle-orm";

import { costUsd, createLlmProvider, type LlmProvider } from "@/server/clients/llm";
import type { ScopedDb } from "@/server/db/scoped";

import {
  assembleBrief,
  renderBrief,
  resolveConfidence,
  type BriefInput,
  type Confidence,
  type ResearchBrief,
} from "./brief";
import {
  parseGenerationOutput,
  repairInstruction,
  type GenerationOutput,
} from "./output";
import { availability, resolveRegion } from "./positioning";
import {
  getActivePrompt,
  getPromptById,
  OUTREACH_PROMPT,
  promptVariables,
  renderTemplate,
  type Prompt,
} from "./prompts";

/**
 * The personalisation service — `PLAN.md` §6.
 *
 * Deliberately free of Next.js: no `"use server"`, no `revalidatePath`, no
 * session lookup. It takes a `ScopedDb` and returns a value. Phase 4 calls it
 * from a Server Action; Phase 5's `message.render` job will call the same
 * function from the worker process, where none of those imports exist.
 */

/**
 * Output ceiling for a generation, set here rather than left to the provider
 * default of 2048.
 *
 * The email itself is under 120 words and its JSON envelope is small, so this
 * is not headroom for the answer — it is headroom for Gemini 2.5's thinking,
 * which bills against the same ceiling and expands to fill whatever is free
 * (`LlmRequest.thinkingBudgetTokens` records the measurements). A long system
 * prompt leaves the thinking less room, and past a certain prompt length the
 * reply comes back `MAX_TOKENS` with a half-written object every single time.
 *
 * Measured 2026-11-02: the UK/EU first-touch prompt — a ~16k-character system
 * message — failed on every lead at 2048 and succeeded on every lead at this
 * value. Raising the ceiling was chosen over turning thinking off, because
 * thinking off would change the output of the India campaign that is already
 * running and has earned a reply; a ceiling the model never reaches changes
 * nothing for a prompt that already fits.
 */
const GENERATION_MAX_OUTPUT_TOKENS = 8_192;

export interface GenerateOptions {
  /** Defaults to the active version of {@link OUTREACH_PROMPT}. */
  promptId?: string;
  /**
   * Generate even when the gate is closed.
   *
   * Off by default, and that default is the feature: a closed gate means the
   * brief holds nothing this business would recognise as being about them, so
   * calling the model spends tokens to produce a mail merge — and then shows
   * the operator a plausible-looking email they are not supposed to send.
   *
   * The playground sets this, because comparing two prompt versions on a thin
   * lead is a legitimate thing to want to do.
   */
  force?: boolean;
  /** Injected in tests. Defaults to the provider named by `LLM_PROVIDER`. */
  provider?: LlmProvider;
  signal?: AbortSignal;
}

export type GenerateResult =
  | {
      kind: "generated";
      generationId: string;
      leadId: string;
      prompt: { id: string; name: string; version: number };
      output: GenerationOutput;
      /** After {@link resolveConfidence} — what the send path must obey. */
      confidence: Confidence;
      gateTier: Confidence;
      modelConfidence: Confidence;
      brief: ResearchBrief;
      usage: {
        inputTokens: number;
        outputTokens: number;
        costUsd: string;
        model: string;
        latencyMs: number;
      };
      /** True when the first reply failed to parse and the repair retry saved it. */
      repaired: boolean;
    }
  | {
      kind: "blocked";
      leadId: string;
      brief: ResearchBrief;
      /** What to paste, in the operator's words. */
      missingContext: string[];
    };

export class GenerationError extends Error {
  constructor(
    message: string,
    readonly kind: "lead_not_found" | "prompt_not_found" | "provider" | "unparseable",
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "GenerationError";
  }
}

/** Everything the brief needs, read in two queries rather than a join per lead. */
async function loadBriefInput(
  data: ScopedDb,
  leadId: string,
): Promise<{ input: BriefInput; firstName: string | null }> {
  const lead = await data.leads.findById(leadId);
  if (!lead) {
    throw new GenerationError("That lead no longer exists.", "lead_not_found");
  }

  const company = lead.companyId ? await data.companies.findById(lead.companyId) : null;

  return {
    firstName: lead.firstName,
    input: {
      firstName: lead.firstName,
      lastName: lead.lastName,
      title: lead.title,
      headline: lead.headline,
      city: lead.city,
      country: lead.country,
      notes: lead.notes,
      company: company
        ? {
            name: company.name,
            industry: company.industry,
            sizeBucket: company.sizeBucket,
            description: company.description,
            keywords: company.keywords,
            foundedYear: company.foundedYear,
            hiringSignal: company.hiringSignal,
            fundingStage: company.fundingStage,
          }
        : null,
    },
  };
}

export async function generateForLead(
  data: ScopedDb,
  leadId: string,
  options: GenerateOptions = {},
): Promise<GenerateResult> {
  const { input, firstName } = await loadBriefInput(data, leadId);
  const brief = assembleBrief(input);

  if (brief.tier === "low" && !options.force) {
    return {
      kind: "blocked",
      leadId,
      brief,
      missingContext: brief.missingContext,
    };
  }

  const prompt = options.promptId
    ? await requirePrompt(data, options.promptId)
    : await getActivePrompt(data, OUTREACH_PROMPT);

  const provider = options.provider ?? createLlmProvider();

  const userMessage = renderTemplate(prompt.userTemplate, promptVariables(prompt), {
    firstName: firstName ?? "",
    title: input.title ?? "",
    company: input.company?.name ?? "",
    // Resolved here, in code, and handed to the model as a finished sentence.
    // The offer genuinely differs — on-site is available in India and nowhere
    // else — and a model asked to infer that from a country string will
    // eventually promise someone in Berlin an office visit. A prompt version
    // that predates this variable simply never references it, and
    // `renderTemplate` ignores values it was not asked for.
    availability: availability[resolveRegion(input.country)].claim,
    brief: renderBrief(brief),
  });

  // Accumulated across both attempts. A reply that failed to parse still spent
  // its tokens, and a cost dashboard that counted only the successful attempt
  // would understate spend by exactly the amount the operator most wants to
  // know about — see `PLAN.md` §6 on edit distance and prompt quality.
  let inputTokens = 0;
  let outputTokens = 0;
  let latencyMs = 0;
  let model = provider.model;
  let repaired = false;

  const first = await provider.complete({
    system: prompt.systemPrompt,
    user: userMessage,
    maxOutputTokens: GENERATION_MAX_OUTPUT_TOKENS,
    signal: options.signal,
  });

  inputTokens += first.inputTokens;
  outputTokens += first.outputTokens;
  latencyMs += first.latencyMs;
  model = first.model;

  let parsed = parseGenerationOutput(first.text);

  if (!parsed.ok) {
    repaired = true;
    const retry = await provider.complete({
      system: prompt.systemPrompt,
      user: `${userMessage}\n\n---\n\n${repairInstruction(parsed.reason, first.text)}`,
      maxOutputTokens: GENERATION_MAX_OUTPUT_TOKENS,
      signal: options.signal,
    });

    inputTokens += retry.inputTokens;
    outputTokens += retry.outputTokens;
    latencyMs += retry.latencyMs;
    model = retry.model;

    const second = parseGenerationOutput(retry.text);
    if (!second.ok) {
      // §6: "on parse failure, retry once with a repair instruction, then fail
      // the job." The tokens are still logged — they were still spent.
      await logFailure(data, {
        leadId,
        promptId: prompt.id,
        model,
        inputTokens,
        outputTokens,
        latencyMs,
        reason: second.reason,
      });

      throw new GenerationError(
        `The model's reply could not be parsed after a repair attempt: ${second.reason}`,
        "unparseable",
      );
    }
    parsed = second;
  }

  const confidence = resolveConfidence(brief.tier, parsed.output.confidence);

  const generation = await data.aiGenerations.insert(
    {
      leadId,
      promptId: prompt.id,
      model,
      inputTokens,
      outputTokens,
      costUsd: costUsd(model, inputTokens, outputTokens),
      latencyMs,
      output: {
        ...parsed.output,
        // Stored alongside the model's own answer, because the send path reads
        // this row and must not have to recompute the gate to know whether it
        // may send.
        resolvedConfidence: confidence,
        gateTier: brief.tier,
        repaired,
      },
      accepted: null,
      edited: null,
    },
    "ai_generation.create",
  );

  await data.activities.insert(
    {
      leadId,
      actor: "ai",
      type: "message_drafted",
      summary:
        confidence === "high"
          ? `Draft written — ${parsed.output.personalisationHook || parsed.output.subject}`
          : "Draft written, held for review — nothing specific enough to send on",
      metadata: {
        generationId: generation.id,
        promptVersion: prompt.version,
        confidence,
        model,
      },
    },
    "ai_generation.create",
  );

  return {
    kind: "generated",
    generationId: generation.id,
    leadId,
    prompt: { id: prompt.id, name: prompt.name, version: prompt.version },
    output: parsed.output,
    confidence,
    gateTier: brief.tier,
    modelConfidence: parsed.output.confidence,
    brief,
    usage: {
      inputTokens,
      outputTokens,
      costUsd: costUsd(model, inputTokens, outputTokens),
      model,
      latencyMs,
    },
    repaired,
  };
}

async function requirePrompt(data: ScopedDb, id: string): Promise<Prompt> {
  const prompt = await getPromptById(data, id);
  if (!prompt) {
    throw new GenerationError(
      "That prompt version no longer exists.",
      "prompt_not_found",
    );
  }
  return prompt;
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

/* -------------------------------------------------------------------------
 * The send gate
 * ---------------------------------------------------------------------- */

export class AutoSendBlocked extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "AutoSendBlocked";
  }
}

type GenerationRow = Awaited<ReturnType<ScopedDb["aiGenerations"]["findById"]>>;

/**
 * Whether a stored generation may be sent without a human reading it.
 *
 * `PLAN.md` §8 Phase 4's Definition of Done: "Low-confidence generations are
 * blocked from auto-send." This is that check, and it reads the *stored*
 * `resolvedConfidence` rather than recomputing — the gate that mattered is the
 * one that was open when the words were written, and re-deriving it later from
 * a lead whose notes have since changed would answer a different question.
 *
 * A row whose output has no `resolvedConfidence` at all is refused. That covers
 * failure rows and anything written before this field existed: an unknown
 * confidence is not a high one.
 *
 * Called by `message.send` immediately before the Gmail API call, in the check
 * chain alongside kill switch, doNotContact and suppression — but only for a
 * message with no human approver on it. A draft the operator read and pressed
 * Send on is not an auto-send, and the refusal below says as much.
 */
export function autoSendDecision(row: NonNullable<GenerationRow>): {
  allowed: boolean;
  reason: string;
} {
  const output = row.output;

  if (typeof output !== "object" || output === null || Array.isArray(output)) {
    return { allowed: false, reason: "The generation has no stored output." };
  }

  const record = output as Record<string, unknown>;

  if (typeof record.error === "string") {
    return { allowed: false, reason: `The generation failed: ${record.error}` };
  }

  if (record.resolvedConfidence !== "high") {
    return {
      allowed: false,
      reason:
        "Confidence is low — there was nothing specific enough about this business to personalise on. Add context and regenerate, or send it by hand.",
    };
  }

  return { allowed: true, reason: "" };
}

export function assertAutoSendable(row: NonNullable<GenerationRow>): void {
  const decision = autoSendDecision(row);
  if (!decision.allowed) throw new AutoSendBlocked(decision.reason);
}

/** Latest generation per lead, for the review queue. */
export function latestGenerationForLead(
  data: ScopedDb,
  leadId: string,
): Promise<NonNullable<GenerationRow> | undefined> {
  return data.aiGenerations.findFirst({
    where: (t) => eq(t.leadId, leadId),
    orderBy: (t) => desc(t.createdAt),
  });
}
