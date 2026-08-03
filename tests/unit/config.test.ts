import { describe, expect, it } from "vitest";

import nextConfig from "../../next.config";
import { CSV_LIMITS } from "@/server/leads/csv/parse";

/**
 * Pins `next.config.ts` to the limits the application enforces.
 *
 * These two numbers live apart because `next.config.ts` is loaded by the Next
 * CLI outside the app's module graph and cannot import from `src/`. Nothing
 * else stops them drifting, and drift is silent in the worst direction: the
 * framework rejects the upload before `uploadCsvAction` can explain why, so the
 * operator gets a 500 instead of "split it and import in parts".
 */
describe("next config", () => {
  const limit = nextConfig.experimental?.serverActions?.bodySizeLimit;

  it("accepts a Server Action body at least as large as the CSV limit", () => {
    expect(typeof limit).toBe("number");
    expect(limit).toBeGreaterThan(CSV_LIMITS.maxBytes);
  });

  it("leaves room for multipart encoding around a maximum-size file", () => {
    // A file at exactly the limit arrives inside a multipart body with headers,
    // boundaries and the other form fields around it. Without headroom the
    // framework would reject a file the application would have accepted.
    expect(Number(limit) - CSV_LIMITS.maxBytes).toBeGreaterThanOrEqual(64 * 1024);
  });
});
