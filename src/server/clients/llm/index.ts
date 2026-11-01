import { serverEnv } from "@/env";

import { createAnthropicProvider } from "./anthropic";
import { createGeminiProvider } from "./gemini";
import { parseGeminiKeys } from "./gemini-keys";
import { createOllamaProvider } from "./ollama";
import type { LlmProvider } from "./types";

export { LlmError, type LlmProvider, type LlmRequest, type LlmResponse } from "./types";
export { costUsd, isPriced, pricingFor, type ModelPricing } from "./pricing";

/**
 * Builds the provider named by `LLM_PROVIDER`.
 *
 * `src/env.ts` already refuses to boot when the selected provider has no key
 * (`checkProviderKeys`), so the non-null assertions the naive version of this
 * function would need are absent: by the time this runs, the invariant holds.
 * The explicit throws below are for the impossible case, and say which env var
 * would fix it rather than dereferencing undefined.
 */
export function createLlmProvider(): LlmProvider {
  const env = serverEnv();

  switch (env.LLM_PROVIDER) {
    case "gemini": {
      const apiKeys = parseGeminiKeys(env.GEMINI_API_KEY, env.GEMINI_API_KEYS);
      if (apiKeys.length === 0) {
        throw new Error(
          "LLM_PROVIDER=gemini requires GEMINI_API_KEY or GEMINI_API_KEYS.",
        );
      }
      return createGeminiProvider({ apiKeys, model: env.GEMINI_MODEL });
    }
    case "anthropic": {
      if (!env.ANTHROPIC_API_KEY) {
        throw new Error("LLM_PROVIDER=anthropic requires ANTHROPIC_API_KEY.");
      }
      return createAnthropicProvider({
        apiKey: env.ANTHROPIC_API_KEY,
        model: env.ANTHROPIC_MODEL,
      });
    }
    case "ollama":
      return createOllamaProvider({
        baseUrl: env.OLLAMA_BASE_URL,
        model: env.OLLAMA_MODEL,
      });
  }
}
