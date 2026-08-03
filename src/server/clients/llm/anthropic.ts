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
 * Anthropic Messages API — the paid upgrade path.
 *
 * `docs/FREE_TIER.md`: "Best quality for this task. Set `ANTHROPIC_API_KEY` and
 * it is used instead." Nothing needs to change but the env var, which is the
 * point of the `LlmProvider` seam.
 *
 * **Not `@anthropic-ai/sdk`, and see `DECISIONS.md` D21.** §0 rule 6 requires
 * every network call to carry a timeout, a retry policy and error mapping, and
 * the ESLint rule that enforces it bans `fetch` outside `src/server/clients/`.
 * An SDK would satisfy neither — it would bring its own retry behaviour that
 * this codebase cannot see or test, and it would move the actual request out of
 * the one directory where network calls are meant to be reviewable.
 */

const BASE_URL = "https://api.anthropic.com/v1/";
const API_VERSION = "2023-06-01";

const responseSchema = z.object({
  content: z.array(
    z.object({ type: z.string(), text: z.string().optional() }),
  ),
  stop_reason: z.string().nullable().optional(),
  model: z.string().optional(),
  usage: z.object({
    input_tokens: z.number().optional(),
    output_tokens: z.number().optional(),
  }),
});

export function createAnthropicProvider(options: {
  apiKey: string;
  model: string;
  http?: HttpClient;
}): LlmProvider {
  const http =
    options.http ??
    createHttpClient({
      baseUrl: BASE_URL,
      timeoutMs: 60_000,
      retry: { attempts: 3, baseDelayMs: 2_000, maxDelayMs: 20_000 },
    });

  return {
    id: "anthropic",
    model: options.model,

    async complete(request: LlmRequest): Promise<LlmResponse> {
      const startedAt = Date.now();

      const payload = await http.request({
        path: "messages",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": options.apiKey,
          "anthropic-version": API_VERSION,
        },
        body: JSON.stringify({
          model: options.model,
          max_tokens: request.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
          temperature: request.temperature ?? DEFAULT_TEMPERATURE,
          system: request.system,
          messages: [{ role: "user", content: request.user }],
        }),
        schema: responseSchema,
        signal: request.signal,
      });

      const latencyMs = Date.now() - startedAt;

      const text = payload.content
        .filter((block) => block.type === "text")
        .map((block) => block.text ?? "")
        .join("");

      if (payload.stop_reason === "max_tokens") {
        throw new LlmError(
          "Anthropic hit the output token ceiling before finishing. Raise maxOutputTokens or shorten the prompt.",
          "truncated",
        );
      }

      if (text.trim().length === 0) {
        throw new LlmError(
          `Anthropic returned no text (stop_reason: ${payload.stop_reason ?? "none"}).`,
          "empty",
        );
      }

      return {
        text,
        inputTokens: payload.usage.input_tokens ?? 0,
        outputTokens: payload.usage.output_tokens ?? 0,
        // The response names the resolved model, which can be more specific
        // than the alias that was requested. Cost is looked up by this, so the
        // authoritative value is the one to record.
        model: payload.model ?? options.model,
        latencyMs,
      };
    },
  };
}
