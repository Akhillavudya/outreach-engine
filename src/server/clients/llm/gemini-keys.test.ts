import { beforeEach, describe, expect, it } from "vitest";

import { HttpError } from "../http";
import { createGeminiProvider } from "./gemini";
import {
  isParked,
  maskKey,
  parkKey,
  parseGeminiKeys,
  resetKeyPool,
  retireKey,
} from "./gemini-keys";
import { LlmError } from "./types";

beforeEach(() => {
  resetKeyPool();
});

describe("parseGeminiKeys", () => {
  it("puts the singular key first and keeps the list order after it", () => {
    expect(parseGeminiKeys("first", "second,third")).toEqual([
      "first",
      "second",
      "third",
    ]);
  });

  it("accepts commas, spaces and newlines as separators", () => {
    expect(parseGeminiKeys(undefined, "a, b\nc\td,,e")).toEqual([
      "a",
      "b",
      "c",
      "d",
      "e",
    ]);
  });

  it("drops a key repeated between the two variables, so it is not tried twice", () => {
    expect(parseGeminiKeys("dup", "dup,other")).toEqual(["dup", "other"]);
  });

  it("is empty when neither variable is set", () => {
    expect(parseGeminiKeys(undefined, undefined)).toEqual([]);
    expect(parseGeminiKeys("", "   ")).toEqual([]);
  });

  it("splits a whole pool pasted into the singular variable", () => {
    // What an operator actually does on being told "add your keys": paste all
    // of them into GEMINI_API_KEY. Read as one key that is a 215-character
    // credential Google rejects, with nothing to say why.
    expect(parseGeminiKeys("k1, k2, k3, k4", undefined)).toEqual([
      "k1",
      "k2",
      "k3",
      "k4",
    ]);
  });
});

describe("maskKey", () => {
  it("names the position and the last four characters, never the key", () => {
    const masked = maskKey("AIzaSecretValue9f3b", 2);
    expect(masked).toBe("key 3 (…9f3b)");
    expect(masked).not.toContain("Secret");
  });
});

describe("parkKey", () => {
  it("treats a per-day quota body as a long cooldown", () => {
    const { daily, cooldownMs } = parkKey("k", {
      body: '{"error":{"details":[{"quotaId":"GenerateRequestsPerDayPerProjectPerModel"}]}}',
    });
    expect(daily).toBe(true);
    expect(cooldownMs).toBeGreaterThan(60 * 60 * 1000);
  });

  it("treats an unrecognised quota body as a short cooldown, rather than guessing a day", () => {
    const { daily, cooldownMs } = parkKey("k", { body: "too many requests" });
    expect(daily).toBe(false);
    expect(cooldownMs).toBeLessThan(10 * 60 * 1000);
  });

  it("prefers Google's own Retry-After over either guess", () => {
    const { cooldownMs } = parkKey("k", {
      body: "per day",
      retryAfterMs: 1_234,
    });
    expect(cooldownMs).toBe(1_234);
  });

  it("stops reporting a key as parked once the cooldown has passed", () => {
    parkKey("k", { body: "slow down", now: 0 });
    expect(isParked("k", 1_000)).toBe(true);
    expect(isParked("k", 10 * 60 * 1000)).toBe(false);
  });
});

describe("retireKey", () => {
  it("parks a rejected key for good", () => {
    retireKey("bad");
    expect(isParked("bad", Number.MAX_SAFE_INTEGER)).toBe(true);
  });
});

/* ---------------------------------------------------------------------------
 * Rotation, which is the behaviour the whole pool exists for.
 * ------------------------------------------------------------------------ */

const OK_PAYLOAD = {
  candidates: [{ content: { parts: [{ text: "hi" }] } }],
  usageMetadata: {},
};

const request = { system: "be helpful", user: "hello" };

function quotaError(body = "per day quota exceeded"): HttpError {
  return new HttpError("429", "rate_limited", {
    url: "https://example.test",
    status: 429,
    attempts: 3,
    body,
  });
}

/**
 * Fails for every key named in `failing`, succeeds for the rest, and records
 * the order keys were tried in.
 */
function poolHttp(failing: Record<string, HttpError>) {
  const tried: string[] = [];
  return {
    tried,
    http: {
      request: async ({
        headers,
        schema,
      }: {
        headers?: Record<string, string>;
        schema: { parse: (value: unknown) => unknown };
      }) => {
        const key = headers?.["x-goog-api-key"] ?? "";
        tried.push(key);
        const failure = failing[key];
        if (failure) throw failure;
        return schema.parse(OK_PAYLOAD);
      },
    } as never,
  };
}

describe("createGeminiProvider key rotation", () => {
  it("moves to the next key when the first is out of quota", async () => {
    const { http, tried } = poolHttp({ k1: quotaError() });
    const res = await createGeminiProvider({
      apiKeys: ["k1", "k2", "k3"],
      model: "m",
      http,
    }).complete(request);

    expect(res.text).toBe("hi");
    expect(tried).toEqual(["k1", "k2"]);
  });

  it("skips a key already known to be exhausted, so the quota is not re-probed every job", async () => {
    const first = poolHttp({ k1: quotaError() });
    await createGeminiProvider({
      apiKeys: ["k1", "k2"],
      model: "m",
      http: first.http,
    }).complete(request);

    // A second provider, as the next job would build.
    const second = poolHttp({ k1: quotaError() });
    await createGeminiProvider({
      apiKeys: ["k1", "k2"],
      model: "m",
      http: second.http,
    }).complete(request);

    expect(second.tried).toEqual(["k2"]);
  });

  it("retires a key Google rejects and carries on with the others", async () => {
    const rejected = new HttpError("400", "client", {
      url: "https://example.test",
      status: 400,
      attempts: 1,
      body: '{"error":{"status":"INVALID_ARGUMENT","message":"API key not valid"}}',
    });
    const { http, tried } = poolHttp({ k1: rejected });

    const res = await createGeminiProvider({
      apiKeys: ["k1", "k2"],
      model: "m",
      http,
    }).complete(request);

    expect(res.text).toBe("hi");
    expect(tried).toEqual(["k1", "k2"]);
    expect(isParked("k1", Number.MAX_SAFE_INTEGER)).toBe(true);
  });

  it("does not spend the pool on a truncated answer, which every key would repeat", async () => {
    const tried: string[] = [];
    const http = {
      request: async ({
        headers,
        schema,
      }: {
        headers?: Record<string, string>;
        schema: { parse: (value: unknown) => unknown };
      }) => {
        tried.push(headers?.["x-goog-api-key"] ?? "");
        return schema.parse({
          candidates: [{ content: { parts: [] }, finishReason: "MAX_TOKENS" }],
          usageMetadata: {},
        });
      },
    } as never;

    await expect(
      createGeminiProvider({ apiKeys: ["k1", "k2", "k3"], model: "m", http }).complete(
        request,
      ),
    ).rejects.toThrow(LlmError);
    expect(tried).toEqual(["k1"]);
  });

  it("does not rotate on a server outage, which another key would also hit", async () => {
    const outage = new HttpError("500", "server", {
      url: "https://example.test",
      status: 500,
      attempts: 3,
    });
    const { http, tried } = poolHttp({ k1: outage, k2: outage, k3: outage });

    await expect(
      createGeminiProvider({ apiKeys: ["k1", "k2", "k3"], model: "m", http }).complete(
        request,
      ),
    ).rejects.toThrow(HttpError);
    expect(tried).toEqual(["k1"]);
  });

  it("reports every key being spent as one actionable error", async () => {
    const { http } = poolHttp({
      k1: quotaError(),
      k2: quotaError(),
      k3: quotaError(),
    });

    await expect(
      createGeminiProvider({ apiKeys: ["k1", "k2", "k3"], model: "m", http }).complete(
        request,
      ),
    ).rejects.toThrow(/All 3 Gemini key\(s\) are out of quota/);
  });

  it("still tries a parked key when every key is parked, rather than refusing to send", async () => {
    parkKey("k1", { body: "per day" });
    parkKey("k2", { body: "per day" });

    // k2 has since recovered — the cooldown was an inference, not a fact.
    const { http, tried } = poolHttp({ k1: quotaError() });
    const res = await createGeminiProvider({
      apiKeys: ["k1", "k2"],
      model: "m",
      http,
    }).complete(request);

    expect(res.text).toBe("hi");
    expect(tried).toEqual(["k1", "k2"]);
  });

  it("refuses to build with no keys at all", () => {
    expect(() => createGeminiProvider({ apiKeys: [], model: "m" })).toThrow(
      /at least one API key/,
    );
  });
});
