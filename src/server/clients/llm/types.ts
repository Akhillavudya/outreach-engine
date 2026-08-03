/**
 * The LLM seam — `docs/FREE_TIER.md`: "`LLM_PROVIDER` selects the
 * implementation. All three satisfy the same interface, so Phase 4's
 * personalisation service is written once."
 *
 * The interface is deliberately smaller than any provider's SDK. It takes a
 * system prompt, a user message, and returns text plus token counts. Nothing
 * about tools, streaming, or multi-turn conversation appears here, because
 * §6's personalisation call is a single request that returns one JSON object —
 * and an interface that promised more would have to be satisfied three times
 * over for features nothing calls.
 */

export interface LlmRequest {
  system: string;
  user: string;
  /**
   * Ceiling on the response. §6 caps the email at 120 words, so the real
   * output is small; the headroom is for the JSON envelope around it.
   */
  maxOutputTokens?: number;
  /**
   * Low by default. This is a task with hard rules about not inventing facts,
   * and sampling temperature is the dial that trades rule-following for
   * variety — the wrong trade when the failure mode is a fabricated client.
   */
  temperature?: number;
  signal?: AbortSignal;
}

export interface LlmResponse {
  text: string;
  /**
   * Reported by the provider, never estimated. `aiGenerations.inputTokens` and
   * `outputTokens` feed the cost dashboard, and a number this layer guessed
   * would make that dashboard confidently wrong.
   */
  inputTokens: number;
  outputTokens: number;
  /** The concrete model that answered, for `aiGenerations.model`. */
  model: string;
  latencyMs: number;
}

export interface LlmProvider {
  /** Matches `LLM_PROVIDER`. */
  readonly id: "gemini" | "anthropic" | "ollama";
  readonly model: string;
  complete(request: LlmRequest): Promise<LlmResponse>;
}

export const DEFAULT_MAX_OUTPUT_TOKENS = 2_048;
export const DEFAULT_TEMPERATURE = 0.4;

/**
 * A provider answered, and the answer is not usable.
 *
 * Distinct from `HttpError`, which covers the call failing. These are the three
 * ways a *successful* response is still not a generation: the prompt was
 * refused, the output was cut off mid-object, or nothing came back at all. Each
 * needs a different sentence in the UI, so each needs to be distinguishable
 * here rather than collapsed into "generation failed".
 */
export class LlmError extends Error {
  constructor(
    message: string,
    readonly kind: "blocked" | "truncated" | "empty",
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "LlmError";
  }
}
