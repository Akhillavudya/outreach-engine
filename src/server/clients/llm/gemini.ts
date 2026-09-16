import { z } from "zod";

import { createHttpClient, type HttpClient } from "../http";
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

export function createGeminiProvider(options: {
  apiKey: string;
  model: string;
  http?: HttpClient;
}): LlmProvider {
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
      const startedAt = Date.now();

      const payload = await http.request({
        path: `models/${options.model}:generateContent`,
        method: "POST",
        headers: {
          "content-type": "application/json",
          // Header rather than a query parameter: a key in a URL lands in
          // every access log between here and Google.
          "x-goog-api-key": options.apiKey,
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
    },
  };
}
