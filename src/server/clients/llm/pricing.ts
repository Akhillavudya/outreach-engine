/**
 * Token prices, in USD per million tokens.
 *
 * §6 requires every generation logged "with token counts and cost", and
 * `aiGenerations.costUsd` is `numeric(12,6)` precisely so fractions of a cent
 * accumulate without drifting.
 *
 * **A missing model prices at zero, and that is a deliberate choice rather than
 * a gap.** The alternative — guessing from a similar model's rate — produces a
 * number that looks authoritative and is wrong, and the operator would have no
 * way to tell. Zero is visibly zero. `isPriced` lets the dashboard say "3
 * generations on an unpriced model" instead of quietly understating spend.
 *
 * Free-tier Gemini genuinely costs nothing, which is why `docs/FREE_TIER.md` is
 * the default — so the cost dashboard leads with *tokens* and shows USD beside
 * them. Tokens are the number that moves while the operator is pre-revenue.
 */

export interface ModelPricing {
  /** USD per million input tokens. */
  inputPerMillion: number;
  /** USD per million output tokens. */
  outputPerMillion: number;
  note?: string;
}

const PRICING: Record<string, ModelPricing> = {
  // Free tier: a standing quota with no billing account, per docs/FREE_TIER.md.
  "gemini-2.5-flash": {
    inputPerMillion: 0,
    outputPerMillion: 0,
    note: "Free tier quota — no billing account attached.",
  },
  "gemini-2.5-pro": {
    inputPerMillion: 0,
    outputPerMillion: 0,
    note: "Free tier quota — no billing account attached.",
  },
  "claude-sonnet-5": { inputPerMillion: 3, outputPerMillion: 15 },
  "claude-opus-5": { inputPerMillion: 15, outputPerMillion: 75 },
  "claude-haiku-4-5-20251001": { inputPerMillion: 1, outputPerMillion: 5 },
};

/** Local inference has no per-token price — the cost is the operator's RAM. */
const LOCAL_PREFIXES = ["llama", "mistral", "qwen", "phi", "gemma", "deepseek"];

export function isPriced(model: string): boolean {
  return model in PRICING || isLocal(model);
}

function isLocal(model: string): boolean {
  const lower = model.toLowerCase();
  return LOCAL_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

export function pricingFor(model: string): ModelPricing | null {
  return PRICING[model] ?? null;
}

/**
 * Cost of one generation, as a fixed-point string for `numeric(12,6)`.
 *
 * A string rather than a number: the column is `numeric` because floating point
 * accumulates error over thousands of rows, and handing Drizzle a float here
 * would reintroduce at the boundary exactly what the column type exists to
 * prevent.
 */
export function costUsd(
  model: string,
  inputTokens: number,
  outputTokens: number,
): string {
  const pricing = pricingFor(model);
  if (!pricing) return "0.000000";

  const total =
    (inputTokens / 1_000_000) * pricing.inputPerMillion +
    (outputTokens / 1_000_000) * pricing.outputPerMillion;

  return total.toFixed(6);
}
