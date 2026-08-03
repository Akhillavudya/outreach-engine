import { describe, expect, it } from "vitest";

import { costUsd, isPriced, pricingFor } from "./pricing";

describe("costUsd", () => {
  it("computes a paid model's cost from both token directions", () => {
    // 1M in at $3, 1M out at $15.
    expect(costUsd("claude-sonnet-5", 1_000_000, 1_000_000)).toBe("18.000000");
  });

  it("keeps fractions of a cent, which is why the column is numeric", () => {
    // 1,000 input tokens at $3/M = $0.003.
    expect(costUsd("claude-sonnet-5", 1_000, 0)).toBe("0.003000");
  });

  it("returns a fixed-point string, never a float", () => {
    const value = costUsd("claude-sonnet-5", 137, 421);
    expect(typeof value).toBe("string");
    expect(value).toMatch(/^\d+\.\d{6}$/);
  });

  it("prices free-tier Gemini at zero, because that is what it costs", () => {
    expect(costUsd("gemini-2.5-flash", 500_000, 200_000)).toBe("0.000000");
  });

  it("prices an unknown model at zero rather than guessing", () => {
    expect(costUsd("some-model-shipped-next-year", 1_000_000, 1_000_000)).toBe(
      "0.000000",
    );
  });
});

describe("isPriced", () => {
  it("separates a known price from an unknown one, so the UI can say which", () => {
    expect(isPriced("claude-sonnet-5")).toBe(true);
    expect(isPriced("gemini-2.5-flash")).toBe(true);
    expect(isPriced("some-model-shipped-next-year")).toBe(false);
  });

  it("treats local models as priced — the cost is real and it is zero", () => {
    expect(isPriced("llama3.1:8b")).toBe(true);
    expect(isPriced("qwen2.5:14b")).toBe(true);
  });
});

describe("pricingFor", () => {
  it("notes why a free-tier rate is zero", () => {
    expect(pricingFor("gemini-2.5-flash")?.note).toMatch(/free tier/i);
  });

  it("returns null for a model it has no rate for", () => {
    expect(pricingFor("nope")).toBeNull();
  });
});
