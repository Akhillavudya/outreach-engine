import { describe, expect, it } from "vitest";

import { editDistance, editRatio } from "./diff";

describe("editDistance", () => {
  it("is zero for identical strings", () => {
    expect(editDistance("hello", "hello")).toBe(0);
  });

  it("counts a substitution as one", () => {
    expect(editDistance("hello", "hallo")).toBe(1);
  });

  it("counts an insertion as one", () => {
    expect(editDistance("hello", "helloo")).toBe(1);
  });

  it("counts a deletion as one", () => {
    expect(editDistance("hello", "hell")).toBe(1);
  });

  it("handles the textbook case", () => {
    expect(editDistance("kitten", "sitting")).toBe(3);
  });

  it("falls back to length against an empty string", () => {
    expect(editDistance("", "abc")).toBe(3);
    expect(editDistance("abc", "")).toBe(3);
    expect(editDistance("", "")).toBe(0);
  });

  it("is symmetric", () => {
    expect(editDistance("draft", "final")).toBe(editDistance("final", "draft"));
  });
});

describe("editRatio", () => {
  it("normalises by the original's length so lengths stay comparable", () => {
    expect(editRatio("abcd", "abcx")).toBe(0.25);
  });

  it("is zero for an untouched draft", () => {
    expect(editRatio("unchanged", "unchanged")).toBe(0);
  });

  it("treats a rewrite from nothing as total", () => {
    expect(editRatio("", "anything")).toBe(1);
  });
});
