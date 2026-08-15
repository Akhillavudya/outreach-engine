import { describe, expect, it } from "vitest";

import { estimateMs, formatDuration, placeQueryFor, planRuns } from "./batch";
import { rankLocalities } from "./localities";
import { ALL_CATEGORIES, categoriesFor, findCategory, termCount } from "./taxonomy";

describe("planRuns", () => {
  const city = "Los Angeles";

  it("multiplies every term by every locality", () => {
    const painting = findCategory("painting");
    expect(painting).not.toBeNull();

    const runs = planRuns({
      city,
      categoryIds: ["painting"],
      localities: ["Venice", "Silver Lake"],
    });

    expect(runs).toHaveLength((painting?.terms.length ?? 0) * 2);
  });

  it("searches the city as a whole when no locality is given", () => {
    const runs = planRuns({ city, categoryIds: ["chiropractic"], localities: [] });

    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      category: "Chiropractic",
      searchTerm: "chiropractor",
      locality: null,
      place: city,
    });
  });

  it("stores the city as the place, never the locality", () => {
    // The board tabs by `place`. A locality landing there would give one tab per
    // neighbourhood, which is the opposite of what the tabs are for.
    const runs = planRuns({
      city,
      categoryIds: ["pest-control"],
      localities: ["Venice"],
    });

    expect(runs.every((run) => run.place === city)).toBe(true);
    expect(runs.every((run) => run.locality === "Venice")).toBe(true);
  });

  it("numbers positions from zero with no gaps", () => {
    const runs = planRuns({
      city,
      categoryIds: ["painting", "dental"],
      localities: ["Venice", "Downtown", "Pasadena"],
    });

    expect(runs.map((run) => run.position)).toEqual(runs.map((_, index) => index));
  });

  it("finishes a whole category before starting the next", () => {
    // The reason for the ordering: a batch stopped half way should leave a
    // complete list of one trade, not a scatter across sixteen.
    const runs = planRuns({
      city,
      categoryIds: ["painting", "dental"],
      localities: ["Venice", "Downtown"],
    });

    const firstDental = runs.findIndex((run) => run.category === "Dental");
    const lastPainting = runs.findLastIndex((run) => run.category === "Painting");
    expect(lastPainting).toBeLessThan(firstDental);
  });

  it("orders categories by the taxonomy, not by the ids given", () => {
    const runs = planRuns({
      city,
      categoryIds: ["dental", "painting"],
      localities: [],
    });

    expect(runs[0]?.category).toBe("Painting");
  });

  it("rotates localities so consecutive searches differ in both halves", () => {
    const runs = planRuns({
      city,
      categoryIds: ["painting"],
      localities: ["Venice", "Downtown", "Pasadena"],
    });

    // Each term covers every locality exactly once…
    const byTerm = new Map<string, string[]>();
    for (const run of runs) {
      const bucket = byTerm.get(run.searchTerm) ?? [];
      bucket.push(run.locality ?? "");
      byTerm.set(run.searchTerm, bucket);
    }
    for (const localities of byTerm.values()) {
      expect([...localities].sort()).toEqual(["Downtown", "Pasadena", "Venice"]);
    }

    // …but not always starting from the same one.
    const starts = new Set([...byTerm.values()].map((localities) => localities[0]));
    expect(starts.size).toBeGreaterThan(1);
  });

  it("ignores blank localities rather than searching an empty string", () => {
    const runs = planRuns({
      city,
      categoryIds: ["chiropractic"],
      localities: ["Venice", "   ", ""],
    });

    expect(runs).toHaveLength(1);
    expect(runs[0]?.locality).toBe("Venice");
  });

  it("returns nothing for an unknown category id", () => {
    expect(planRuns({ city, categoryIds: ["not-a-category"], localities: [] })).toEqual([]);
  });
});

describe("placeQueryFor", () => {
  it("qualifies a locality with its city", () => {
    // "pest control Venice" is a search in Italy.
    expect(placeQueryFor("Venice", "Los Angeles")).toBe("Venice, Los Angeles");
  });

  it("does not repeat the city when they are the same", () => {
    expect(placeQueryFor("Los Angeles", "Los Angeles")).toBe("Los Angeles");
  });

  it("falls back to the city alone", () => {
    expect(placeQueryFor(null, "Los Angeles")).toBe("Los Angeles");
    expect(placeQueryFor("  ", "Los Angeles")).toBe("Los Angeles");
  });
});

describe("estimateMs", () => {
  it("counts one fewer gap than searches", () => {
    // Nothing waits before the first search, so a batch of one is just the
    // search itself.
    const one = estimateMs(1, 3);
    const two = estimateMs(2, 3);
    expect(two - one).toBeGreaterThan(one);
  });

  it("is zero for an empty plan", () => {
    expect(estimateMs(0, 3)).toBe(0);
  });

  it("grows with pages", () => {
    expect(estimateMs(100, 5)).toBeGreaterThan(estimateMs(100, 1));
  });
});

describe("formatDuration", () => {
  it("uses minutes below an hour", () => {
    expect(formatDuration(25 * 60_000)).toBe("about 25 minutes");
  });

  it("never rounds down to zero", () => {
    expect(formatDuration(4_000)).toBe("about 1 minutes");
  });

  it("uses half hours in the single digits", () => {
    expect(formatDuration(2.5 * 3_600_000)).toBe("about 2.5 hours");
    expect(formatDuration(3 * 3_600_000)).toBe("about 3 hours");
  });

  it("uses whole hours beyond ten", () => {
    expect(formatDuration(13.4 * 3_600_000)).toBe("about 13 hours");
  });
});

describe("the taxonomy", () => {
  it("has unique category ids", () => {
    const ids = ALL_CATEGORIES.map((category) => category.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("has unique labels, because the board groups by them", () => {
    // Two categories sharing a label would merge into one group on the board
    // and there would be no way to tell from the page that they had.
    const labels = ALL_CATEGORIES.map((category) => category.label);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it("gives every category at least one term", () => {
    for (const category of ALL_CATEGORIES) {
      expect(category.terms.length).toBeGreaterThan(0);
    }
  });

  it("counts terms across a selection", () => {
    const ids = ["painting", "dental"];
    const expected = categoriesFor(ids).reduce((sum, c) => sum + c.terms.length, 0);
    expect(termCount(ids)).toBe(expected);
  });

  it("ignores unknown ids rather than throwing", () => {
    expect(termCount(["painting", "nope"])).toBe(termCount(["painting"]));
  });
});

describe("rankLocalities", () => {
  const node = (name: string, place: string) => ({
    type: "node" as const,
    id: Math.random(),
    tags: { name, place },
  });

  it("keeps named parts of a city", () => {
    const found = rankLocalities(
      [node("Venice", "suburb"), node("Silver Lake", "neighbourhood")],
      "Los Angeles",
    );
    expect(found.map((l) => l.name)).toEqual(["Venice", "Silver Lake"]);
  });

  it("drops the city itself", () => {
    // Searching "house cleaning Los Angeles, Los Angeles" seventy times is the
    // un-split search this whole feature exists to replace.
    const found = rankLocalities([node("Los Angeles", "city")], "Los Angeles");
    expect(found).toEqual([]);
  });

  it("drops the city when it was typed with a state", () => {
    const found = rankLocalities([node("Austin", "city")], "Austin, Texas");
    expect(found).toEqual([]);
  });

  it("drops administrative names nobody writes in a bio", () => {
    const found = rankLocalities(
      [
        node("Council District 11", "suburb"),
        node("Census Tract 2117", "neighbourhood"),
        node("Ward 4", "quarter"),
        node("Sector 17", "suburb"),
      ],
      "Los Angeles",
    );
    expect(found).toEqual([]);
  });

  it("keeps a real place whose name merely contains a number", () => {
    const found = rankLocalities([node("Area 51", "suburb")], "Las Vegas");
    expect(found.map((l) => l.name)).toEqual(["Area 51"]);
  });

  it("drops names with no letters in them", () => {
    expect(rankLocalities([node("11", "suburb")], "Los Angeles")).toEqual([]);
  });

  it("de-duplicates a place tagged twice, keeping the better kind", () => {
    const found = rankLocalities(
      [node("Venice", "neighbourhood"), node("Venice", "suburb")],
      "Los Angeles",
    );
    expect(found).toEqual([{ name: "Venice", kind: "suburb" }]);
  });

  it("orders coarse places before fine ones", () => {
    const found = rankLocalities(
      [node("Little Tokyo", "neighbourhood"), node("Santa Monica", "town")],
      "Los Angeles",
    );
    expect(found.map((l) => l.name)).toEqual(["Santa Monica", "Little Tokyo"]);
  });

  it("ignores elements with no name or no place tag", () => {
    const found = rankLocalities(
      [
        { type: "node", id: 1, tags: { place: "suburb" } },
        { type: "node", id: 2, tags: { name: "Venice" } },
        { type: "node", id: 3 },
      ],
      "Los Angeles",
    );
    expect(found).toEqual([]);
  });

  it("ignores place kinds the query did not ask for", () => {
    // A hamlet has no Instagram businesses in it.
    expect(rankLocalities([node("Tiny", "hamlet")], "Los Angeles")).toEqual([]);
  });
});
