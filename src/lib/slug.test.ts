import { describe, expect, it } from "vitest";

import { slugify, workspaceSlugBase } from "./slug";

describe("slugify", () => {
  it("lowercases and hyphenates", () => {
    expect(slugify("Acme Digital Studio")).toBe("acme-digital-studio");
  });

  it("folds accented Latin to its base letter instead of dropping it", () => {
    expect(slugify("Café Ltd")).toBe("cafe-ltd");
  });

  it("collapses runs of punctuation into a single hyphen", () => {
    expect(slugify("A  --  B__C")).toBe("a-b-c");
  });

  it("trims leading and trailing hyphens", () => {
    expect(slugify("  !!hello!!  ")).toBe("hello");
  });

  it("returns an empty string when nothing ASCII survives", () => {
    expect(slugify("日本語")).toBe("");
    expect(slugify("🎉")).toBe("");
  });

  it("truncates without leaving a trailing hyphen", () => {
    const slug = slugify("a".repeat(40) + " " + "b".repeat(40));
    expect(slug.length).toBeLessThanOrEqual(48);
    expect(slug.endsWith("-")).toBe(false);
  });
});

describe("workspaceSlugBase", () => {
  it("prefers the display name", () => {
    expect(workspaceSlugBase("Acme Digital", "ops@acme.com")).toBe("acme-digital");
  });

  it("falls back to the email local part when there is no name", () => {
    expect(workspaceSlugBase(null, "ops.team@acme.com")).toBe("ops-team");
  });

  it("falls back to the email when the name has no ASCII equivalent", () => {
    expect(workspaceSlugBase("日本語", "ops@acme.com")).toBe("ops");
  });

  it("falls back to a fixed stem when neither yields anything", () => {
    expect(workspaceSlugBase("🎉", "日本@acme.com")).toBe("workspace");
  });
});
