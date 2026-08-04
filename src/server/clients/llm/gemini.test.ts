import { describe, expect, it } from "vitest";

import type { HttpClient } from "../http";
import { createGeminiProvider } from "./gemini";
import { LlmError } from "./types";

/**
 * The provider is exercised through an injected {@link HttpClient}, so these
 * tests cover the response *mapping* — which is where the bugs live — without
 * a network call or an API key.
 */
function stubHttp(payload: unknown): HttpClient {
  return {
    request: async ({ schema }) => schema.parse(payload),
  };
}

function provider(payload: unknown) {
  return createGeminiProvider({
    apiKey: "test-key",
    model: "gemini-2.5-flash",
    http: stubHttp(payload),
  });
}

const request = { system: "be helpful", user: "hello" };

describe("createGeminiProvider", () => {
  it("returns the text and the provider's own token counts", async () => {
    const result = await provider({
      candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
      usageMetadata: { promptTokenCount: 812, candidatesTokenCount: 143 },
    }).complete(request);

    expect(result.text).toBe('{"ok":true}');
    expect(result.inputTokens).toBe(812);
    expect(result.outputTokens).toBe(143);
    expect(result.model).toBe("gemini-2.5-flash");
  });

  it("joins multi-part responses rather than taking only the first", async () => {
    const result = await provider({
      candidates: [{ content: { parts: [{ text: '{"a":' }, { text: "1}" }] } }],
      usageMetadata: {},
    }).complete(request);

    expect(result.text).toBe('{"a":1}');
  });

  it("reports a token ceiling as truncation, not as a malformed response", async () => {
    // Without this the partial JSON reaches the Zod parse downstream and fails
    // with a confusing message about a missing field.
    await expect(
      provider({
        candidates: [
          {
            content: { parts: [{ text: '{"subject":"hi' }] },
            finishReason: "MAX_TOKENS",
          },
        ],
        usageMetadata: {},
      }).complete(request),
    ).rejects.toMatchObject({ kind: "truncated" });
  });

  it("reports a refused prompt as blocked", async () => {
    await expect(
      provider({ promptFeedback: { blockReason: "SAFETY" } }).complete(request),
    ).rejects.toMatchObject({ kind: "blocked" });
  });

  it("reports an empty candidate rather than returning an empty generation", async () => {
    const error = await provider({
      candidates: [{ content: { parts: [] }, finishReason: "STOP" }],
      usageMetadata: {},
    })
      .complete(request)
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(LlmError);
    expect((error as LlmError).kind).toBe("empty");
  });

  it("defaults absent token counts to zero rather than NaN", async () => {
    const result = await provider({
      candidates: [{ content: { parts: [{ text: "hi" }] } }],
    }).complete(request);

    expect(result.inputTokens).toBe(0);
    expect(result.outputTokens).toBe(0);
  });
});
