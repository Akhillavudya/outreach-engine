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
  /**
   * What shape the answer is, which is not the same question as what the
   * prompt asks for.
   *
   * `"json"` is the default because the two original callers — §6's
   * personalisation and the reply classifier — both parse an object, and
   * asking for JSON at the API level removes the most common repair-retry
   * cause. But a provider told to emit JSON emits a JSON *value*, so a prompt
   * that asks for prose gets back a quoted string literal with `\n` and
   * `—` escaped into it. That is what happened to every meeting brief
   * written before 2026-09-16: correct content, stored unreadable.
   *
   * `"text"` is therefore not a relaxation of a safety rail. It is the
   * accurate declaration for a call whose answer was never an object.
   */
  responseFormat?: "json" | "text";
  /**
   * Cap on hidden reasoning tokens, for models that bill thinking against the
   * output ceiling. Gemini 2.5 does; Anthropic and Ollama do not, and ignore
   * this.
   *
   * It exists because `maxOutputTokens` alone cannot express the constraint.
   * Gemini's thinking expands to fill whatever budget is available — measured
   * on 2026-09-16 at 1052 thought tokens against a 2048 ceiling and 3051
   * against 8192 — so raising the ceiling buys proportionally less answer, and
   * the brief kept failing with `MAX_TOKENS` at roughly a 7% margin. `0` turns
   * thinking off, which for the brief was both faster (3.6s against 8s) and
   * longer in actual prose.
   */
  thinkingBudgetTokens?: number;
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
