import { describe, expect, it } from "vitest";

import { parseClientEnv, parseServerEnv, type RawEnv } from "./env";

const KEY_32 = Buffer.alloc(32, 1).toString("base64");

function baseEnv(overrides: RawEnv = {}): RawEnv {
  return {
    DATABASE_URL: "postgresql://user:pass@localhost:5433/outreach",
    AUTH_SECRET: KEY_32,
    ENCRYPTION_KEY: KEY_32,
    UNSUBSCRIBE_SECRET: KEY_32,
    LLM_PROVIDER: "ollama",
    ...overrides,
  };
}

describe("parseServerEnv", () => {
  it("accepts a minimal valid environment and applies defaults", () => {
    const env = parseServerEnv(baseEnv());

    expect(env.NODE_ENV).toBe("development");
    expect(env.WORKER_CONCURRENCY).toBe(5);
    expect(env.LLM_PROVIDER).toBe("ollama");
    expect(env.ANTHROPIC_MODEL).toBe("claude-sonnet-5");
  });

  it("falls back to DATABASE_URL when DIRECT_DATABASE_URL is absent", () => {
    const env = parseServerEnv(baseEnv());
    expect(env.DIRECT_DATABASE_URL).toBe(env.DATABASE_URL);
  });

  it("prefers an explicit DIRECT_DATABASE_URL", () => {
    const direct = "postgresql://user:pass@direct.example:5432/outreach";
    const env = parseServerEnv(baseEnv({ DIRECT_DATABASE_URL: direct }));
    expect(env.DIRECT_DATABASE_URL).toBe(direct);
  });

  it("rejects a non-postgres DATABASE_URL", () => {
    expect(() => parseServerEnv(baseEnv({ DATABASE_URL: "mysql://x/y" }))).toThrow(
      /DATABASE_URL/,
    );
  });

  it("rejects an ENCRYPTION_KEY that is not 32 bytes", () => {
    const short = Buffer.alloc(16, 1).toString("base64");
    expect(() => parseServerEnv(baseEnv({ ENCRYPTION_KEY: short }))).toThrow(
      /ENCRYPTION_KEY/,
    );
  });

  it("requires GEMINI_API_KEY when the provider is gemini", () => {
    expect(() => parseServerEnv(baseEnv({ LLM_PROVIDER: "gemini" }))).toThrow(
      /GEMINI_API_KEY/,
    );
  });

  it("requires ANTHROPIC_API_KEY when the provider is anthropic", () => {
    expect(() => parseServerEnv(baseEnv({ LLM_PROVIDER: "anthropic" }))).toThrow(
      /ANTHROPIC_API_KEY/,
    );
  });

  it("accepts gemini once its key is present", () => {
    const env = parseServerEnv(
      baseEnv({ LLM_PROVIDER: "gemini", GEMINI_API_KEY: "AIza-test" }),
    );
    expect(env.LLM_PROVIDER).toBe("gemini");
    expect(env.GEMINI_MODEL).toBe("gemini-2.5-flash");
  });

  it("rejects a half-configured google oauth pair", () => {
    expect(() => parseServerEnv(baseEnv({ AUTH_GOOGLE_ID: "id-only" }))).toThrow(
      /AUTH_GOOGLE_SECRET/,
    );
  });

  it("verifies with DNS unless told otherwise, whatever keys are present", () => {
    // Setting a Hunter key for lead sourcing must not silently change what
    // every import costs — see `leads/verification/registry.ts`.
    const env = parseServerEnv(baseEnv({ HUNTER_API_KEY: "hunter-key" }));
    expect(env.EMAIL_VERIFIER).toBe("dns");
  });

  it("requires HUNTER_API_KEY when the verifier is hunter", () => {
    expect(() => parseServerEnv(baseEnv({ EMAIL_VERIFIER: "hunter" }))).toThrow(
      /HUNTER_API_KEY/,
    );
    expect(
      parseServerEnv(baseEnv({ EMAIL_VERIFIER: "hunter", HUNTER_API_KEY: "k" }))
        .EMAIL_VERIFIER,
    ).toBe("hunter");
  });

  it("requires a from address when resend is configured", () => {
    expect(() => parseServerEnv(baseEnv({ RESEND_API_KEY: "re_test" }))).toThrow(
      /TRANSACTIONAL_FROM/,
    );
  });

  it("coerces WORKER_CONCURRENCY and enforces its bounds", () => {
    expect(parseServerEnv(baseEnv({ WORKER_CONCURRENCY: "12" })).WORKER_CONCURRENCY).toBe(
      12,
    );
    expect(() => parseServerEnv(baseEnv({ WORKER_CONCURRENCY: "0" }))).toThrow(
      /WORKER_CONCURRENCY/,
    );
  });

  it("treats a blank .env entry as absent, not as an empty value", () => {
    // This is what dotenv produces for `APOLLO_API_KEY=` on its own line.
    const env = parseServerEnv(
      baseEnv({
        APOLLO_API_KEY: "",
        HUNTER_API_KEY: "   ",
        SENTRY_DSN: "",
        GEMINI_MODEL: "",
      }),
    );

    expect(env.APOLLO_API_KEY).toBeUndefined();
    expect(env.HUNTER_API_KEY).toBeUndefined();
    expect(env.SENTRY_DSN).toBeUndefined();
    // A blank value must fall through to the default, not override it.
    expect(env.GEMINI_MODEL).toBe("gemini-2.5-flash");
  });

  it("still rejects a blank value for a required variable", () => {
    expect(() => parseServerEnv(baseEnv({ DATABASE_URL: "" }))).toThrow(/DATABASE_URL/);
  });

  it("reports every problem at once rather than the first", () => {
    let message = "";
    try {
      parseServerEnv({ LLM_PROVIDER: "ollama" });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("DATABASE_URL");
    expect(message).toContain("AUTH_SECRET");
    expect(message).toContain("ENCRYPTION_KEY");
  });
});

describe("parseClientEnv", () => {
  it("requires NEXT_PUBLIC_APP_URL to be a url", () => {
    expect(() => parseClientEnv({ NEXT_PUBLIC_APP_URL: "not-a-url" })).toThrow(
      /NEXT_PUBLIC_APP_URL/,
    );
    expect(parseClientEnv({ NEXT_PUBLIC_APP_URL: "https://app.example" })).toEqual({
      NEXT_PUBLIC_APP_URL: "https://app.example",
    });
  });
});
