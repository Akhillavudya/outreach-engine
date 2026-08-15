import { costUsd, createLlmProvider, LlmError, type LlmProvider } from "@/server/clients/llm";
import type { ScopedDb } from "@/server/db/scoped";
import { getActivePrompt, promptVariables, renderTemplate } from "@/server/ai/prompts";

import type { InstagramProspect } from "./repository";

/**
 * Writes the Instagram DM for one prospect.
 *
 * Shares §6's rules — prompt loaded from `aiPrompts` by name, every call logged
 * to `aiGenerations` with its cost — and departs from it in two places, both
 * deliberate:
 *
 *  1. **Plain text, not JSON.** `ai/output.ts` parses a
 *     `{ subject, body, personalisationHook, confidence }` envelope because an
 *     email has a subject line and an auto-send path that needs a machine-
 *     readable confidence. A DM has neither. Asking for JSON here would add a
 *     parse-failure mode and a repair retry to buy a field nothing reads.
 *
 *  2. **No hard gate.** §6 blocks auto-send below `high` confidence. Nothing
 *     auto-sends on this channel — Instagram offers no API that would let it,
 *     and the operator reads every message before pasting it. What replaces the
 *     gate is {@link thinness}: the UI is told when a prospect had too little
 *     to personalise on, and shows it, rather than a service refusing to answer.
 */

/** The `aiPrompts.name` this service loads. */
export const INSTAGRAM_DM_PROMPT = "instagram.dm";

/**
 * Instagram's DM limit is 1000 characters. Aiming well under it: a cold DM that
 * fills the box is one nobody reads, and the prompt asks for far less than this.
 * The ceiling exists so a runaway generation cannot produce something unsendable.
 */
export const MAX_DM_CHARS = 900;

export class DraftError extends Error {
  constructor(
    message: string,
    readonly kind: "prospect_not_found" | "prompt_not_found" | "provider" | "empty",
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "DraftError";
  }
}

export interface DraftOptions {
  /** Injected in tests. Defaults to the provider named by `LLM_PROVIDER`. */
  provider?: LlmProvider;
  signal?: AbortSignal;
}

export interface DraftResult {
  prospectId: string;
  body: string;
  model: string;
  /** Why this draft may be weak, in the operator's words. Empty when it is not. */
  warnings: string[];
  usage: {
    inputTokens: number;
    outputTokens: number;
    costUsd: string;
    latencyMs: number;
  };
}

/**
 * What this prospect gives the model to work with.
 *
 * The same judgement `ai/brief.ts` makes for email, applied to the two fields
 * Google actually returns. A bio is the one genuinely specific thing here:
 * the handle is a name, the category and place are what *was searched for* and
 * so are true of every row in the result set. A draft written without a bio is
 * a mail merge, and the operator should be told before they send it.
 */
export function thinness(prospect: InstagramProspect): string[] {
  const warnings: string[] = [];

  const bio = prospect.bio?.trim() ?? "";
  if (bio === "") {
    warnings.push(
      "No bio was captured for this account, so the draft has nothing specific to work from. Open the profile and paste something into notes, or write this one by hand.",
    );
  } else if (bio.length < 40) {
    warnings.push(
      "The captured bio is very short. Check the draft says something this business would recognise as being about them.",
    );
  }

  if (prospect.followers !== null && prospect.followers < 100) {
    warnings.push(
      "Under 100 followers — this may be a dormant or personal account rather than a working business.",
    );
  }

  return warnings;
}

/**
 * Strips the wrappers a model puts around a message it was asked to write.
 *
 * Every provider does at least one of these at least some of the time: a
 * "Here's the DM:" preamble, the whole thing in a fenced code block, or
 * surrounding quotes. Each would be pasted into Instagram verbatim.
 */
export function cleanDraft(text: string): string {
  let body = text.trim();

  // A fenced block, with or without a language tag.
  const fenced = /^```[a-zA-Z]*\s*\n?([\s\S]*?)\n?```$/.exec(body);
  if (fenced?.[1]) body = fenced[1].trim();

  // A single leading line that announces the message rather than being it.
  body = body.replace(
    /^(?:here(?:'s| is)(?: the)?[^\n:]*|draft|message|dm)\s*:?\s*\n+/i,
    "",
  );

  // Matched wrapping quotes around the entire message.
  const quoted = /^(["“'])([\s\S]*)(["”'])$/.exec(body);
  if (quoted?.[2] && !quoted[2].includes("\n\n")) body = quoted[2].trim();

  return body.trim();
}

export async function draftForProspect(
  data: ScopedDb,
  prospectId: string,
  options: DraftOptions = {},
): Promise<DraftResult> {
  const prospect = await data.instagramProspects.findById(prospectId);
  if (!prospect) {
    throw new DraftError("That prospect no longer exists.", "prospect_not_found");
  }

  const prompt = await getActivePrompt(data, INSTAGRAM_DM_PROMPT);
  const provider = options.provider ?? createLlmProvider();

  const user = renderTemplate(prompt.userTemplate, promptVariables(prompt), {
    handle: prospect.handle,
    displayName: prospect.displayName ?? "",
    followers: prospect.followers === null ? "" : String(prospect.followers),
    bio: prospect.bio ?? "",
    category: prospect.category ?? "",
    place: prospect.place ?? "",
    website: prospect.websiteUrl ?? "",
    notes: prospect.notes ?? "",
  });

  let response;
  try {
    response = await provider.complete({
      // No `maxOutputTokens` override. A DM is ~250 tokens at the 900-character
      // ceiling, so a tight budget looked free — and it is not: on a thinking
      // model the reasoning tokens are charged against this same ceiling before
      // a single character of the message is emitted. Measured against
      // `gemini-2.5-flash`, a 600-token budget returned `finishReason:
      // MAX_TOKENS` with an empty message every time. `DEFAULT_MAX_OUTPUT_TOKENS`
      // is what every other caller uses; the length limit that actually matters
      // is `MAX_DM_CHARS`, enforced below on the text we get back.
      system: prompt.systemPrompt,
      user,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (cause) {
    // An `LlmError` already says which of the three ways it failed; anything
    // else is the call itself not completing. Both become one kind here
    // because the operator's next action is the same: try again.
    throw new DraftError(
      cause instanceof LlmError
        ? `The model did not return a usable message (${cause.kind}).`
        : "The model could not be reached.",
      "provider",
      { cause },
    );
  }

  const body = cleanDraft(response.text).slice(0, MAX_DM_CHARS);
  const cost = costUsd(response.model, response.inputTokens, response.outputTokens);

  // Logged before the empty check, so a call that produced nothing still shows
  // up on `/ai/costs`. It was still billed.
  await data.aiGenerations.insert(
    {
      // No foreign key: `aiGenerations.leadId` references `leads`, and an
      // Instagram prospect is deliberately not one. The id is carried in the
      // output payload instead, which is enough to answer "what did this cost
      // us per prospect" without inventing a nullable second FK column.
      leadId: null,
      promptId: prompt.id,
      model: response.model,
      inputTokens: response.inputTokens,
      outputTokens: response.outputTokens,
      costUsd: cost,
      latencyMs: response.latencyMs,
      output: {
        channel: "instagram",
        prospectId,
        handle: prospect.handle,
        body,
        warnings: thinness(prospect),
      },
      accepted: null,
      edited: null,
    },
    "ai_generation.create",
  );

  if (body === "") {
    throw new DraftError("The model returned an empty message.", "empty");
  }

  await data.instagramProspects.update(
    prospectId,
    { draftBody: body, draftModel: response.model, draftedAt: new Date() },
    "instagramProspect.draft",
  );

  return {
    prospectId,
    body,
    model: response.model,
    warnings: thinness(prospect),
    usage: {
      inputTokens: response.inputTokens,
      outputTokens: response.outputTokens,
      costUsd: cost,
      latencyMs: response.latencyMs,
    },
  };
}
