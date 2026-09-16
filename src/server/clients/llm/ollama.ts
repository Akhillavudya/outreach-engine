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
 * Local inference via Ollama — zero cost and zero data egress.
 *
 * `docs/FREE_TIER.md` is honest about the trade: "Needs ~8 GB RAM and is weaker
 * at strict JSON output." §6's contract is strict JSON with a confidence score
 * and a `missingContext` array, so expect the repair retry to earn its keep
 * here. `format: "json"` below is Ollama's constrained-decoding switch, which
 * is the strongest lever available.
 *
 * The timeout is far longer than the hosted providers': a local 8B model on
 * CPU can take a minute on a prompt the API answers in three seconds, and a
 * timeout that fires mid-generation looks like a broken feature rather than a
 * slow machine.
 */

const responseSchema = z.object({
  response: z.string().optional(),
  done_reason: z.string().optional(),
  prompt_eval_count: z.number().optional(),
  eval_count: z.number().optional(),
});

export function createOllamaProvider(options: {
  baseUrl: string;
  model: string;
  http?: HttpClient;
}): LlmProvider {
  const http =
    options.http ??
    createHttpClient({
      baseUrl: options.baseUrl.endsWith("/") ? options.baseUrl : `${options.baseUrl}/`,
      timeoutMs: 300_000,
      // Retrying local inference mostly re-spends minutes of CPU on the same
      // answer. One retry covers "the server was still loading the model".
      retry: { attempts: 2, baseDelayMs: 1_000, maxDelayMs: 4_000 },
    });

  return {
    id: "ollama",
    model: options.model,

    async complete(request: LlmRequest): Promise<LlmResponse> {
      const startedAt = Date.now();

      const payload = await http.request({
        path: "api/generate",
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: options.model,
          system: request.system,
          prompt: request.user,
          stream: false,
          // Constrained decoding, and the same caveat as Gemini's
          // `responseMimeType`: it makes a prose answer come back as a quoted
          // JSON string. Only sent when the caller is actually parsing one.
          ...((request.responseFormat ?? "json") === "json" ? { format: "json" } : {}),
          options: {
            temperature: request.temperature ?? DEFAULT_TEMPERATURE,
            num_predict: request.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
          },
        }),
        schema: responseSchema,
        signal: request.signal,
      });

      const latencyMs = Date.now() - startedAt;
      const text = payload.response ?? "";

      if (payload.done_reason === "length") {
        throw new LlmError(
          "Ollama hit the output token ceiling before finishing. Raise maxOutputTokens or shorten the prompt.",
          "truncated",
        );
      }

      if (text.trim().length === 0) {
        throw new LlmError(
          `Ollama returned no text (done_reason: ${payload.done_reason ?? "none"}).`,
          "empty",
        );
      }

      return {
        text,
        inputTokens: payload.prompt_eval_count ?? 0,
        outputTokens: payload.eval_count ?? 0,
        model: options.model,
        latencyMs,
      };
    },
  };
}
