import { beforeEach, describe, expect, it } from "vitest";

import { resetUuidv7State, uuidv7, uuidv7Timestamp } from "./uuid";

const UUID_SHAPE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("uuidv7", () => {
  beforeEach(() => {
    resetUuidv7State();
  });

  it("produces a well-formed v7 id with the correct version and variant bits", () => {
    expect(uuidv7()).toMatch(UUID_SHAPE);
  });

  it("embeds the supplied timestamp", () => {
    const when = Date.UTC(2026, 7, 2, 12, 0, 0);
    expect(uuidv7Timestamp(uuidv7(when))).toBe(when);
  });

  it("is unique across a large batch", () => {
    const ids = new Set(Array.from({ length: 10_000 }, () => uuidv7()));
    expect(ids.size).toBe(10_000);
  });

  it("sorts lexicographically in generation order", () => {
    const ids = Array.from({ length: 500 }, () => uuidv7());
    expect([...ids].sort()).toEqual(ids);
  });

  it("stays monotonic for ids issued within a single millisecond", () => {
    const frozen = 1_700_000_000_000;
    const ids = Array.from({ length: 1_000 }, () => uuidv7(frozen));
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(1_000);
  });

  it("stays monotonic when the clock moves backwards", () => {
    const first = uuidv7(1_700_000_000_000);
    const second = uuidv7(1_600_000_000_000);
    expect(second > first).toBe(true);
  });

  it("borrows from the next millisecond once the counter is exhausted", () => {
    const frozen = 1_700_000_000_000;
    // 4096 counter values, plus enough headroom that a random seed cannot
    // avoid the rollover.
    const ids = Array.from({ length: 5_000 }, () => uuidv7(frozen));
    expect([...ids].sort()).toEqual(ids);

    const last = ids.at(-1);
    expect(last).toBeDefined();
    expect(uuidv7Timestamp(last ?? "")).toBeGreaterThan(frozen);
  });
});

describe("uuidv7Timestamp", () => {
  it("rejects a string that is not a uuid", () => {
    expect(() => uuidv7Timestamp("nope")).toThrow(/not a uuid v7/);
  });

  it("rejects a uuid of a different version", () => {
    expect(() => uuidv7Timestamp("00000000-0000-4000-8000-000000000000")).toThrow(
      /not a uuid v7/,
    );
  });
});
