import { z } from "zod";

import { createHttpClient, HttpError, type HttpClient } from "../http";
import {
  isParked,
  maskKey,
  parkKey,
  parseGeminiKeys,
  retireKey,
} from "./gemini-keys";
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_TEMPERATURE,
  LlmError,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
} from "./types";

/**
 * Google AI Studio's `generateContent` — the free-tier default
 * (`docs/FREE_TIER.md`).
 *
 * Built on `createHttpClient` rather than `@google/generative-ai` for the
 * reason §0 rule 6 gives: every network call needs a timeout, a retry policy
 * and error mapping, and an SDK brings its own opinions about all three. The
 * request body here is four fields; the dependency would not be earning its
 * place.
 */

const BASE_URL = "https://generativelanguage.googleapis.com/v1beta/";

/**
 * Only the fields that are actually read. Anything else Google adds arrives,
 * is ignored, and does not break the parse — but a *missing* candidate or a
 * missing usage block is a real failure, so those are required.
 */
const responseSchema = z.object({
  candidates: z
    .array(
      z.object({
        content: z
          .object({
            parts: z.array(z.object({ text: z.string().optional() })).optional(),
          })
          .optional(),
        finishReason: z.string().optional(),
      }),
    )
    .optional(),
  usageMetadata: z
    .object({
      promptTokenCount: z.number().optional(),
      candidatesTokenCount: z.number().optional(),
    })
    .optional(),
  promptFeedback: z.object({ blockReason: z.string().optional() }).optional(),
});

/**
 * Whether a failure means "this key is spent" rather than "this request was
 * bad".
 *
 * The distinction decides whether rotating to another key can help, and getting
 * it wrong is expensive in both directions: treating a malformed prompt as a
 * quota problem burns all six keys on a request that was never going to work,
 * while treating exhaustion as fatal stops the campaign with five good keys
 * untouched.
 *
 * A 429 is unambiguous. Google also answers an exhausted project with 403 plus
 * `RESOURCE_EXHAUSTED` in the body, which is why the body is inspected rather
 * than the status alone.
 */
function isQuotaFailure(error: HttpError): boolean {
  if (error.kind === "rate_limited") return true;
  const body = error.context.body ?? "";
  return (
    error.context.status === 403 &&
    /RESOURCE_EXHAUSTED|quota|rate limit/i.test(body)
  );
}

/** Whether Google rejected the key itself, which no amount of waiting fixes. */
function isKeyRejected(error: HttpError): boolean {
  const body = error.context.body ?? "";
  const status = error.context.status;
  if (status !== 400 && status !== 403) return false;
  return /API_KEY_INVALID|API key not valid|API key expired|PERMISSION_DENIED/i.test(
    body,
  );
}

export function createGeminiProvider(options: {
  /** A single key. Equivalent to `apiKeys: [apiKey]`. */
  apiKey?: string;
  /** The pool, tried in order. Takes precedence over `apiKey`. */
  apiKeys?: readonly string[];
  model: string;
  http?: HttpClient;
}): LlmProvider {
  const keys =
    options.apiKeys && options.apiKeys.length > 0
      ? options.apiKeys
      : parseGeminiKeys(options.apiKey, undefined);

  if (keys.length === 0) {
    throw new Error(
      "createGeminiProvider needs at least one API key (GEMINI_API_KEY or GEMINI_API_KEYS).",
    );
  }

  const http =
    options.http ??
    createHttpClient({
      baseUrl: BASE_URL,
      timeoutMs: 60_000,
      // Generation is slower and costlier to repeat than a lookup, and the
      // free tier rate-limits per minute — so back off further, not harder.
      retry: { attempts: 3, baseDelayMs: 2_000, maxDelayMs: 20_000 },
    });

  return {
    id: "gemini",
    model: options.model,

    async complete(request: LlmRequest): Promise<LlmResponse> {
      /*
       * Live keys first, then the parked ones as a last resort.
       *
       * The fallback matters more than it looks. A cooldown is an inference
       * from an error body, not a fact, and the daily one lasts hours — so if
       * every key is parked, refusing to send would mean a campaign stopped by
       * this module's own guess. Trying a parked key costs one request and
       * re-parks it if the guess was right.
       */
      const live = keys.filter((key) => !isParked(key));
      const order = live.length > 0 ? [...live, ...keys.filter(isParked)] : keys;

      let lastError: unknown;

      for (const key of order) {
        try {
          return await attempt(key, request);
        } catch (error) {
          lastError = error;

          // Not a transport failure: a refusal, a truncation or an empty
          // answer. Another key would produce the same thing, so rotating
          // would just spend the pool to arrive at the same error.
          if (error instanceof LlmError) throw error;
          if (!(error instanceof HttpError)) throw error;

          const index = keys.indexOf(key);

          if (isKeyRejected(error)) {
            retireKey(key);
            console.warn(
              `[gemini] ${maskKey(key, index)} was rejected by Google and will not be used again this run.`,
            );
            continue;
          }

          if (isQuotaFailure(error)) {
            const { cooldownMs, daily } = parkKey(key, {
              body: error.context.body,
              retryAfterMs: error.context.retryAfterMs,
            });
            console.warn(
              `[gemini] ${maskKey(key, index)} is out of quota (${
                daily ? "daily" : "rate limit"
              }); parked for ${Math.round(cooldownMs / 1000)}s, trying the next key.`,
            );
            continue;
          }

          // A timeout, a 5xx or a malformed response. `createHttpClient` has
          // already retried it; another key would hit the same outage.
          throw error;
        }
      }

      if (lastError instanceof HttpError && isQuotaFailure(lastError)) {
        throw new LlmError(
          `All ${keys.length} Gemini key(s) are out of quota. Add another key to GEMINI_API_KEYS, or wait for the daily quota to reset.`,
          "blocked",
          { cause: lastError },
        );
      }
      throw lastError ?? new Error("Gemini had no key to try.");
    },
  };

  async function attempt(apiKey: string, request: LlmRequest): Promise<LlmResponse> {
    {
      const startedAt = Date.now();

      const payload = await http.request({
        path: `models/${options.model}:generateContent`,
        method: "POST",
        headers: {
          "content-type": "application/json",
          // Header rather than a query parameter: a key in a URL lands in
          // every access log between here and Google.
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: request.system }] },
          contents: [{ role: "user", parts: [{ text: request.user }] }],
          generationConfig: {
            temperature: request.temperature ?? DEFAULT_TEMPERATURE,
            maxOutputTokens: request.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
            // Asking for JSON at the API level rather than only in the prompt
            // removes the most common repair-retry cause: a model that wrapped
            // its object in ```json fences. Omitted for `"text"`, where it
            // would instead be the cause of a defect — see `LlmRequest`.
            ...((request.responseFormat ?? "json") === "json"
              ? { responseMimeType: "application/json" }
              : {}),
            // Sent only when the caller asked, so a request that says nothing
            // about thinking keeps Google's default rather than inheriting an
            // opinion from this layer.
            ...(request.thinkingBudgetTokens === undefined
              ? {}
              : { thinkingConfig: { thinkingBudget: request.thinkingBudgetTokens } }),
          },
        }),
        schema: responseSchema,
        signal: request.signal,
      });

      const latencyMs = Date.now() - startedAt;

      if (payload.promptFeedback?.blockReason) {
        throw new LlmError(
          `Gemini refused the prompt (${payload.promptFeedback.blockReason}).`,
          "blocked",
        );
      }

      const candidate = payload.candidates?.[0];
      const text = (candidate?.content?.parts ?? [])
        .map((part) => part.text ?? "")
        .join("");

      // MAX_TOKENS returns a *partial* object that would fail the Zod parse
      // downstream with a confusing message about a missing field. Naming the
      // real cause here saves that confusion.
      if (candidate?.finishReason === "MAX_TOKENS") {
        throw new LlmError(
          `Gemini hit the output token ceiling before finishing. Raise maxOutputTokens or shorten the prompt.`,
          "truncated",
        );
      }

      if (text.trim().length === 0) {
        throw new LlmError(
          `Gemini returned no text (finishReason: ${candidate?.finishReason ?? "none"}).`,
          "empty",
        );
      }

      return {
        text,
        inputTokens: payload.usageMetadata?.promptTokenCount ?? 0,
        outputTokens: payload.usageMetadata?.candidatesTokenCount ?? 0,
        model: options.model,
        latencyMs,
      };
    }
  }
}
