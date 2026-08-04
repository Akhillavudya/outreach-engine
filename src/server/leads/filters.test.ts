import { describe, expect, it } from "vitest";

import {
  DEFAULT_PAGE_SIZE,
  EMPTY_QUERY,
  activeFilterCount,
  drillHref,
  fromSavedViewQuery,
  hasActiveFilters,
  isDrilled,
  leadQuerySchema,
  leadQueryToHref,
  leadQueryToSearchParams,
  parseLeadQuery,
  sameLeadQuery,
  toSavedViewQuery,
  type LeadQuery,
} from "./filters";

/**
 * The grid's query state has to survive three round trips —
 * URL → server → saved view → URL — and this file is where that is proved.
 *
 * Two properties matter more than any individual filter:
 *
 * 1. **Round-tripping is lossless.** A query that goes out to the URL and comes
 *    back must be the same query. If it is not, a saved view silently means
 *    something different the second time it is opened.
 * 2. **Parsing never throws.** Every value here arrives from an address bar,
 *    where anything at all can be typed. The right answer to nonsense is the
 *    unfiltered grid, not an error page whose cause is the URL that rendered it.
 */

function query(overrides: Partial<LeadQuery> = {}): LeadQuery {
  return leadQuerySchema.parse(overrides);
}

describe("parseLeadQuery", () => {
  it("returns the empty query for an empty URL", () => {
    expect(parseLeadQuery({})).toEqual(EMPTY_QUERY);
    expect(hasActiveFilters(parseLeadQuery({}))).toBe(false);
  });

  it("reads comma-separated and repeated parameters alike", () => {
    expect(parseLeadQuery({ stage: "new,replied" }).stage).toEqual(["new", "replied"]);
    expect(parseLeadQuery({ stage: ["new", "replied"] }).stage).toEqual([
      "new",
      "replied",
    ]);
  });

  it("normalises order and duplicates away", () => {
    // Otherwise `?stage=new,replied` and `?stage=replied,new` would be two
    // different saved views returning identical rows, and neither would ever
    // match the other in the views bar.
    const a = parseLeadQuery({ stage: "replied,new,new" });
    const b = parseLeadQuery({ stage: "new,replied" });
    expect(a.stage).toEqual(b.stage);
    expect(sameLeadQuery(a, b)).toBe(true);
  });

  it("drops values that are not in the enum rather than failing", () => {
    const parsed = parseLeadQuery({ stage: "new,banana", status: "not-a-status" });
    expect(parsed.stage).toEqual(["new"]);
    expect(parsed.status).toEqual([]);
  });

  it("keeps the good parameters when one is unusable", () => {
    // A stale `?per=37` in a bookmark must not also discard the stage filter
    // sitting next to it.
    const parsed = parseLeadQuery({ stage: "replied", per: "37" });
    expect(parsed.stage).toEqual(["replied"]);
    expect(parsed.perPage).toBe(DEFAULT_PAGE_SIZE);
  });

  it("survives hostile input without throwing", () => {
    const hostile: Record<string, string>[] = [
      { page: "-1" },
      { page: "99999999999" },
      { page: "NaN" },
      { per: "1000000" },
      { since: "not-a-date" },
      { until: "2026-13-45" },
      { owner: "'; drop table leads; --" },
      { tag: "not-a-uuid,also-not" },
      { sort: "score); delete from leads" },
      { dir: "sideways" },
      { q: "x".repeat(5_000) },
    ];

    for (const params of hostile) {
      expect(() => parseLeadQuery(params)).not.toThrow();
    }
  });

  it("refuses a tag that is not a uuid", () => {
    // `tag` goes into an `IN (…)` against a uuid column, so a non-uuid would
    // be a type error at the database rather than an empty result.
    expect(parseLeadQuery({ tag: "not-a-uuid" }).tag).toEqual([]);
  });

  it("clamps the page rather than accepting an absurd offset", () => {
    expect(parseLeadQuery({ page: "-4" }).page).toBe(1);
    expect(parseLeadQuery({ page: "0" }).page).toBe(1);
  });

  it("reads the tri-state parameters in both spellings", () => {
    expect(parseLeadQuery({ dnc: "1" }).dnc).toBe(true);
    expect(parseLeadQuery({ dnc: "0" }).dnc).toBe(false);
    expect(parseLeadQuery({}).dnc).toBeNull();

    expect(parseLeadQuery({ email: "has" }).hasEmail).toBe(true);
    expect(parseLeadQuery({ email: "none" }).hasEmail).toBe(false);
  });

  it("distinguishes 'not set' from 'set to false'", () => {
    // The difference is real: no filter shows everyone, `dnc=0` shows only the
    // contactable ones. Collapsing them would silently hide leads.
    expect(parseLeadQuery({}).dnc).toBeNull();
    expect(parseLeadQuery({ dnc: "0" }).dnc).toBe(false);
    expect(hasActiveFilters(parseLeadQuery({ dnc: "0" }))).toBe(true);
  });
});

describe("leadQueryToSearchParams", () => {
  it("writes nothing for an unfiltered grid", () => {
    // A clean `/leads` URL is how the operator can tell at a glance that they
    // are seeing everything.
    expect(leadQueryToSearchParams(EMPTY_QUERY).toString()).toBe("");
    expect(leadQueryToHref(EMPTY_QUERY)).toBe("/leads");
  });

  it("omits values that are already the default", () => {
    const href = leadQueryToHref(query({ stage: ["new"], dir: "desc", page: 1 }));
    expect(href).toBe("/leads?stage=new");
  });

  it("round-trips every filter without loss", () => {
    const original = query({
      q: "priya sharma",
      stage: ["replied", "positive"],
      status: ["valid"],
      source: ["csv"],
      tag: [
        "019fc426-bc7d-737f-8e65-956c18ae37ed",
        "019fc426-bdd7-7050-be17-bbf70b1f9078",
      ],
      owner: "none",
      dnc: false,
      hasEmail: true,
      since: "2026-01-01",
      until: "2026-08-03",
      sort: "score",
      dir: "asc",
      page: 4,
      perPage: 100,
    });

    const params = leadQueryToSearchParams(original);
    const returned = parseLeadQuery(Object.fromEntries(params.entries()));

    expect(returned).toEqual(original);
  });

  it("round-trips a query that is entirely default", () => {
    const params = leadQueryToSearchParams(EMPTY_QUERY);
    expect(parseLeadQuery(Object.fromEntries(params.entries()))).toEqual(EMPTY_QUERY);
  });

  it("escapes a search term rather than letting it break the URL", () => {
    const href = leadQueryToHref(query({ q: "a&b=c d" }));
    const returned = parseLeadQuery(
      Object.fromEntries(new URL(href, "https://x.test").searchParams.entries()),
    );
    expect(returned.q).toBe("a&b=c d");
  });
});

describe("saved views", () => {
  it("stores the filter but not the page", () => {
    // A view called "Replied last week" means the same thing every time it is
    // opened. Storing page four would reopen it empty once the result shrank.
    const stored = toSavedViewQuery(query({ stage: ["replied"], page: 4 }));
    expect(stored).not.toHaveProperty("page");
    expect(fromSavedViewQuery(stored).page).toBe(1);
  });

  it("falls back to the empty query for a payload it cannot read", () => {
    expect(fromSavedViewQuery({ stage: "not-an-array" })).toEqual(EMPTY_QUERY);
    expect(fromSavedViewQuery(null)).toEqual(EMPTY_QUERY);
    expect(fromSavedViewQuery("garbage")).toEqual(EMPTY_QUERY);
  });

  it("treats two queries differing only by page as the same view", () => {
    expect(sameLeadQuery(query({ page: 1 }), query({ page: 7 }))).toBe(true);
  });

  it("treats a different sort order as a different view", () => {
    // "Newest first" and "highest score first" over the same filters are two
    // different things to look at, and a view that silently re-sorted itself
    // would be worse than one that did not match.
    expect(sameLeadQuery(query({ sort: "created" }), query({ sort: "score" }))).toBe(
      false,
    );
  });
});

describe("filter counting", () => {
  it("does not count sorting or paging as filters", () => {
    const sorted = query({ sort: "score", dir: "asc", page: 3, perPage: 100 });
    expect(hasActiveFilters(sorted)).toBe(false);
    expect(activeFilterCount(sorted)).toBe(0);
  });

  it("counts a date range as one filter, not two", () => {
    expect(activeFilterCount(query({ since: "2026-01-01", until: "2026-02-01" }))).toBe(
      1,
    );
  });

  it("counts each distinct filter once", () => {
    expect(activeFilterCount(query({ q: "x", stage: ["new"], dnc: true }))).toBe(3);
  });

  it("counts a whole drill as one filter", () => {
    // Four parameters, but the operator made one gesture: they clicked a
    // number on /analytics.
    const drilled = query({
      metric: "positive",
      campaign: "8f1c6a44-2f0e-4c5d-9f52-9b6a1f4b7e10",
      step: 2,
      from: "2026-08-01",
      to: "2026-08-07",
    });
    expect(activeFilterCount(drilled)).toBe(1);
    expect(hasActiveFilters(drilled)).toBe(true);
  });
});

/**
 * Phase 9's drill-through — §8: "Every number drills through to its lead list."
 *
 * The property that matters is that a link built from a figure on `/analytics`
 * parses back into the same filter on arrival. If it does not, the operator
 * clicks a number saying 9 and lands on a list of some other size, with nothing
 * on screen to say which one is wrong.
 */
describe("drill-through", () => {
  const campaignId = "8f1c6a44-2f0e-4c5d-9f52-9b6a1f4b7e10";

  function parseHref(href: string): LeadQuery {
    const search = new URL(href, "https://example.test").searchParams;
    return parseLeadQuery(Object.fromEntries(search.entries()));
  }

  it("round-trips a step-level drill", () => {
    const href = drillHref({
      metric: "replied",
      campaignId,
      stepIndex: 2,
      from: "2026-08-01",
      to: "2026-08-07",
    });

    const parsed = parseHref(href);
    expect(parsed.metric).toBe("replied");
    expect(parsed.campaign).toBe(campaignId);
    expect(parsed.step).toBe(2);
    expect(parsed.from).toBe("2026-08-01");
    expect(parsed.to).toBe("2026-08-07");
    expect(parsed.by).toBe("sent");
    expect(isDrilled(parsed)).toBe(true);
  });

  it("keeps the reply anchor, because the two count different sets", () => {
    const parsed = parseHref(
      drillHref({ metric: "positive", by: "replied", from: "2026-08-03" }),
    );
    expect(parsed.by).toBe("replied");
  });

  it("carries the segment through so the list matches the number", () => {
    const tag = "3d0b7e2c-51a4-4a1f-9c33-2b6d7c8e9f01";
    expect(parseHref(drillHref({ metric: "contacted", tag: [tag] })).tag).toEqual([tag]);
  });

  it("leaves step 0 in the URL — it is the opener, not an absent filter", () => {
    // `if (query.step)` would drop this. Step 0 is the first email in every
    // sequence and the one most worth drilling into.
    const parsed = parseHref(drillHref({ metric: "contacted", stepIndex: 0 }));
    expect(parsed.step).toBe(0);
    expect(isDrilled(parsed)).toBe(true);
  });

  it("ignores a drill nobody asked for", () => {
    expect(isDrilled(EMPTY_QUERY)).toBe(false);
    expect(parseLeadQuery({ metric: "banana" }).metric).toBeNull();
    expect(parseLeadQuery({ step: "-4" }).step).toBeNull();
  });
});
