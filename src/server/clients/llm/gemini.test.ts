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

const OK_PAYLOAD = {
  candidates: [{ content: { parts: [{ text: "hi" }] } }],
  usageMetadata: {},
};

/**
 * The tests above assert on what comes back. These assert on what goes out,
 * which needs the request body kept rather than discarded.
 */
function captureGenerationConfig(): {
  http: HttpClient;
  read: () => Record<string, unknown>;
} {
  let sent: Record<string, unknown> | undefined;

  return {
    http: {
      request: async ({ body, schema }) => {
        sent = (JSON.parse(String(body)) as { generationConfig: Record<string, unknown> })
          .generationConfig;
        return schema.parse(OK_PAYLOAD);
      },
    },
    read: () => sent ?? {},
  };
}

async function generationConfigFor(
  extra: Partial<Parameters<ReturnType<typeof createGeminiProvider>["complete"]>[0]>,
): Promise<Record<string, unknown>> {
  const { http, read } = captureGenerationConfig();
  await createGeminiProvider({ apiKey: "test-key", model: "gemini-2.5-flash", http }).complete({
    ...request,
    ...extra,
  });
  return read();
}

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

  describe("generationConfig", () => {
    it("asks for JSON when the caller says nothing, so the parsing callers are unchanged", async () => {
      const config = await generationConfigFor({});

      expect(config.responseMimeType).toBe("application/json");
    });

    it("does not ask for JSON when the answer is prose", async () => {
      // The whole point of `"text"`: with the mime type set, a prose answer
      // comes back as a quoted JSON string and is stored with its newlines
      // escaped, which is how every meeting brief before 2026-09-16 was saved.
      const config = await generationConfigFor({ responseFormat: "text" });

      expect(config).not.toHaveProperty("responseMimeType");
    });

    it("omits thinkingConfig entirely when no budget is given", async () => {
      // Absent, not zero — an unspecified budget keeps Google's default rather
      // than this layer silently turning thinking off for every caller.
      const config = await generationConfigFor({});

      expect(config).not.toHaveProperty("thinkingConfig");
    });

    it("sends a zero thinking budget rather than treating it as absent", async () => {
      const config = await generationConfigFor({ thinkingBudgetTokens: 0 });

      expect(config.thinkingConfig).toEqual({ thinkingBudget: 0 });
    });

    it("passes a non-zero thinking budget through", async () => {
      const config = await generationConfigFor({ thinkingBudgetTokens: 512 });

      expect(config.thinkingConfig).toEqual({ thinkingBudget: 512 });
    });
  });
});
