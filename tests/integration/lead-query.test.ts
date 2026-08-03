import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { refreshLeadStatistics } from "@/server/db/queries/maintenance";
import { scopedDb, type ScopedDb } from "@/server/db/scoped";
import { leadQuerySchema, type LeadQuery } from "@/server/leads/filters";
import {
  getLeadDetail,
  getLeadTimeline,
  listLeadFacets,
  listLeads,
  listMatchingLeadIds,
} from "@/server/leads/query";

import { dropWorkspace, seedWorkspace, type WorkspaceFixture } from "./fixtures";

/**
 * The lead grid's read path — `PLAN.md` §8 Phase 3.
 *
 * Definition of Done: "10,000 seeded leads filter and paginate in under 300ms
 * server time." That is asserted literally at the bottom of this file, against
 * a real Postgres with the real indexes.
 *
 * The rest of the file exists because `src/server/db/queries/` is the one place
 * in the codebase where the workspace filter is written by hand instead of
 * supplied by `scopedDb`. Every filter is therefore checked twice: that it
 * selects the right rows, and that it cannot see the neighbouring workspace.
 */

function query(overrides: Partial<LeadQuery> = {}): LeadQuery {
  return leadQuerySchema.parse(overrides);
}

describe("lead grid queries", () => {
  let fixture: WorkspaceFixture;
  let other: WorkspaceFixture;
  let data: ScopedDb;
  let otherData: ScopedDb;

  /** Ids of the leads seeded below, by the name they were given. */
  const leadIds = new Map<string, string>();
  const tagIds = new Map<string, string>();

  beforeAll(async () => {
    fixture = await seedWorkspace("grid");
    other = await seedWorkspace("grid-other");
    data = scopedDb(fixture.workspaceId, fixture.actor);
    otherData = scopedDb(other.workspaceId, other.actor);

    const acme = await data.companies.insert({
      name: "Acme Robotics",
      domain: "acme.test",
    });
    const bolt = await data.companies.insert({
      name: "Bolt Logistics",
      domain: "bolt.test",
    });

    const hot = await data.tags.insert({ name: "hot", color: "#d97757" });
    const cold = await data.tags.insert({ name: "cold", color: "#6aa9d8" });
    tagIds.set("hot", hot.id);
    tagIds.set("cold", cold.id);

    const seeds = [
      {
        key: "priya",
        firstName: "Priya",
        lastName: "Sharma",
        email: "priya@acme.test",
        title: "Head of Ops",
        companyId: acme.id,
        stage: "replied" as const,
        emailStatus: "valid" as const,
        source: "csv" as const,
        score: 80,
        tags: ["hot"],
        ownerId: fixture.userId,
      },
      {
        key: "diego",
        firstName: "Diego",
        lastName: "Alvarez",
        email: "diego@bolt.test",
        title: "CTO",
        companyId: bolt.id,
        stage: "new" as const,
        emailStatus: "unverified" as const,
        source: "manual" as const,
        score: 20,
        tags: ["cold"],
        ownerId: null,
      },
      {
        key: "wen",
        firstName: "Wen",
        lastName: "Li",
        email: "wen@acme.test",
        title: "Analyst",
        companyId: acme.id,
        stage: "new" as const,
        emailStatus: "invalid" as const,
        source: "csv" as const,
        score: 5,
        tags: [],
        ownerId: null,
        doNotContact: true,
      },
      {
        key: "noemail",
        firstName: "Sam",
        lastName: "Okafor",
        email: null,
        title: null,
        companyId: null,
        stage: "researching" as const,
        emailStatus: "unverified" as const,
        source: "places" as const,
        score: 0,
        tags: [],
        ownerId: null,
      },
    ];

    for (const seed of seeds) {
      const lead = await data.leads.insert({
        firstName: seed.firstName,
        lastName: seed.lastName,
        email: seed.email,
        title: seed.title,
        companyId: seed.companyId,
        stage: seed.stage,
        emailStatus: seed.emailStatus,
        source: seed.source,
        score: seed.score,
        ownerId: seed.ownerId,
        doNotContact: seed.doNotContact ?? false,
        consentBasis: "legitimate_interest",
      });
      leadIds.set(seed.key, lead.id);

      for (const tag of seed.tags) {
        const tagId = tagIds.get(tag);
        if (tagId) await data.leadTags.insert({ leadId: lead.id, tagId });
      }
    }

    // A decoy in the neighbouring workspace that matches every filter below.
    const otherCompany = await otherData.companies.insert({
      name: "Acme Robotics",
      domain: "acme.test",
    });
    await otherData.leads.insert({
      firstName: "Priya",
      lastName: "Sharma",
      email: "priya@acme.test",
      title: "Head of Ops",
      companyId: otherCompany.id,
      stage: "replied",
      emailStatus: "valid",
      source: "csv",
      consentBasis: "legitimate_interest",
    });
  });

  afterAll(async () => {
    await dropWorkspace(fixture.workspaceId);
    await dropWorkspace(other.workspaceId);
  });

  /** The fixture seeds one lead of its own, so counts include it. */
  const FIXTURE_LEADS = 1;
  const SEEDED_LEADS = 4;
  const TOTAL = FIXTURE_LEADS + SEEDED_LEADS;

  describe("filtering", () => {
    it("returns every lead in the workspace and none from another", async () => {
      const page = await listLeads(data, query());
      expect(page.total).toBe(TOTAL);

      const emails = page.rows.map((row) => row.email);
      expect(emails).toContain("priya@acme.test");
      // Both workspaces hold a lead with this address; exactly one row came back.
      expect(emails.filter((email) => email === "priya@acme.test")).toHaveLength(1);
    });

    it("searches names, emails, titles and company names", async () => {
      const byName = await listLeads(data, query({ q: "sharma" }));
      expect(byName.rows.map((r) => r.id)).toEqual([leadIds.get("priya")]);

      const byFullName = await listLeads(data, query({ q: "priya sh" }));
      expect(byFullName.rows.map((r) => r.id)).toEqual([leadIds.get("priya")]);

      const byEmail = await listLeads(data, query({ q: "bolt.test" }));
      expect(byEmail.rows.map((r) => r.id)).toEqual([leadIds.get("diego")]);

      const byTitle = await listLeads(data, query({ q: "analyst" }));
      expect(byTitle.rows.map((r) => r.id)).toEqual([leadIds.get("wen")]);

      // Matches through the company join, not through any column on `leads`.
      const byCompany = await listLeads(data, query({ q: "robotics" }));
      expect(byCompany.rows.map((r) => r.id).sort()).toEqual(
        [leadIds.get("priya"), leadIds.get("wen")].sort(),
      );
    });

    it("does not let a wildcard in the search term match everything", async () => {
      // `%` is a LIKE metacharacter. Unescaped, this search would return the
      // whole table and look like the filter had silently failed open.
      const page = await listLeads(data, query({ q: "%" }));
      expect(page.total).toBe(0);
    });

    it("filters by stage, email status and source", async () => {
      // Three, not two: `seedWorkspace` contributes a lead of its own and
      // `leads.stage` defaults to `new`.
      const byStage = await listLeads(data, query({ stage: ["new"] }));
      const stageIds = byStage.rows.map((r) => r.id);
      expect(stageIds).toContain(leadIds.get("diego"));
      expect(stageIds).toContain(leadIds.get("wen"));
      expect(stageIds).not.toContain(leadIds.get("priya"));

      const byStatus = await listLeads(data, query({ status: ["invalid"] }));
      expect(byStatus.rows.map((r) => r.id)).toEqual([leadIds.get("wen")]);

      const bySource = await listLeads(data, query({ source: ["places"] }));
      expect(bySource.rows.map((r) => r.id)).toEqual([leadIds.get("noemail")]);
    });

    it("filters by tag, and by having no tags at all", async () => {
      const hot = tagIds.get("hot");
      if (!hot) throw new Error("fixture: missing tag");

      const tagged = await listLeads(data, query({ tag: [hot] }));
      expect(tagged.rows.map((r) => r.id)).toEqual([leadIds.get("priya")]);

      const untagged = await listLeads(data, query({ untagged: true }));
      const ids = untagged.rows.map((r) => r.id);
      expect(ids).toContain(leadIds.get("wen"));
      expect(ids).toContain(leadIds.get("noemail"));
      expect(ids).not.toContain(leadIds.get("priya"));
    });

    it("filters by owner, including leads nobody owns", async () => {
      const mine = await listLeads(data, query({ owner: fixture.userId }));
      const ids = mine.rows.map((r) => r.id);
      expect(ids).toContain(leadIds.get("priya"));
      expect(ids).not.toContain(leadIds.get("diego"));

      const orphaned = await listLeads(data, query({ owner: "none" }));
      expect(orphaned.rows.map((r) => r.id)).toContain(leadIds.get("diego"));
    });

    it("filters on do-not-contact and on having an address", async () => {
      const blocked = await listLeads(data, query({ dnc: true }));
      expect(blocked.rows.map((r) => r.id)).toEqual([leadIds.get("wen")]);

      const missing = await listLeads(data, query({ hasEmail: false }));
      expect(missing.rows.map((r) => r.id)).toEqual([leadIds.get("noemail")]);
    });

    it("treats the date bounds as inclusive calendar days", async () => {
      const today = new Date().toISOString().slice(0, 10);
      // Every lead here was created seconds ago. An exclusive upper bound, or
      // one truncated to midnight, would return nothing — which is the bug
      // this asserts against.
      const page = await listLeads(data, query({ since: today, until: today }));
      expect(page.total).toBe(TOTAL);
    });

    it("combines filters with AND, not OR", async () => {
      const page = await listLeads(data, query({ stage: ["new"], status: ["invalid"] }));
      expect(page.rows.map((r) => r.id)).toEqual([leadIds.get("wen")]);
    });
  });

  describe("row shape", () => {
    it("carries the company, owner and tags of each lead", async () => {
      const page = await listLeads(data, query({ q: "sharma" }));
      const row = page.rows[0];
      expect(row?.companyName).toBe("Acme Robotics");
      expect(row?.companyDomain).toBe("acme.test");
      expect(row?.ownerId).toBe(fixture.userId);
      expect(row?.tags.map((tag) => tag.name)).toEqual(["hot"]);
    });

    it("gives a lead with no company or tags empty values rather than dropping it", async () => {
      const page = await listLeads(data, query({ q: "okafor" }));
      const row = page.rows[0];
      // A LEFT JOIN written as an inner one would lose this row entirely, and
      // the operator would never learn that a lead they imported is missing.
      expect(row?.id).toBe(leadIds.get("noemail"));
      expect(row?.companyName).toBeNull();
      expect(row?.tags).toEqual([]);
    });
  });

  describe("sorting and pagination", () => {
    it("sorts by name, company and score", async () => {
      const byName = await listLeads(data, query({ sort: "name", dir: "asc" }));
      const names = byName.rows.map((r) => `${r.firstName} ${r.lastName}`);
      expect(names[0]).toBe("Diego Alvarez");

      const byScore = await listLeads(data, query({ sort: "score", dir: "desc" }));
      expect(byScore.rows[0]?.id).toBe(leadIds.get("priya"));

      // `company` is not a column on `leads` — this sorts through the join.
      const byCompany = await listLeads(data, query({ sort: "company", dir: "asc" }));
      expect(byCompany.rows[0]?.companyName).toBe("Acme Robotics");
    });

    it("reports the full total on every page, not the page's own size", async () => {
      const first = await listLeads(data, query({ perPage: 25, page: 1 }));
      expect(first.rows).toHaveLength(TOTAL);
      expect(first.total).toBe(TOTAL);
    });

    it("rejects a page size that is not one of the offered ones", () => {
      // `perPage` comes from the URL. An open value would let a visitor ask for
      // a single page of every lead in the workspace.
      expect(() => query({ perPage: 5_000 as never })).toThrow();
    });

    it("returns an empty page past the end rather than failing", async () => {
      const page = await listLeads(data, query({ page: 500 }));
      expect(page.rows).toEqual([]);
      expect(page.total).toBe(TOTAL);
    });
  });

  describe("facets", () => {
    it("counts stages as if the stage filter were not applied", async () => {
      // This is what makes the stage tabs useful: each one has to say how many
      // rows it *would* reveal, not how many are already on screen.
      const facets = await listLeadFacets(data, query({ stage: ["new"] }));
      // `replied` is filtered out of the rows but still counted, which is the
      // whole point — otherwise every tab but the active one would read zero.
      expect(facets.stages["new"]).toBe(3);
      expect(facets.stages["replied"]).toBe(1);
    });

    it("still narrows stage counts by the other filters", async () => {
      const facets = await listLeadFacets(
        data,
        query({ stage: ["new"], source: ["csv"] }),
      );
      expect(facets.stages["new"]).toBe(1);
      expect(facets.stages["researching"]).toBeUndefined();
    });

    it("counts how many leads carry each tag", async () => {
      const facets = await listLeadFacets(data, query());
      const hot = facets.tags.find((tag) => tag.name === "hot");
      const cold = facets.tags.find((tag) => tag.name === "cold");
      expect(hot?.count).toBe(1);
      expect(cold?.count).toBe(1);
    });
  });

  describe("select all matching", () => {
    it("returns every matching id, not just the visible page", async () => {
      const ids = await listMatchingLeadIds(data, query({ perPage: 25, page: 1 }));
      expect(ids).toHaveLength(TOTAL);
      expect(new Set(ids).size).toBe(TOTAL);
    });

    it("never returns an id from another workspace", async () => {
      const ids = await listMatchingLeadIds(data, query({ q: "sharma" }));
      expect(ids).toEqual([leadIds.get("priya")]);
    });
  });

  describe("lead detail and timeline", () => {
    it("returns the lead with its company and tags", async () => {
      const id = leadIds.get("priya");
      if (!id) throw new Error("fixture: missing lead");

      const lead = await getLeadDetail(data, id);
      expect(lead?.companyName).toBe("Acme Robotics");
      expect(lead?.tags.map((tag) => tag.name)).toEqual(["hot"]);
      expect(lead?.consentBasis).toBe("legitimate_interest");
    });

    it("refuses a lead in another workspace", async () => {
      const id = leadIds.get("priya");
      if (!id) throw new Error("fixture: missing lead");

      // The same id, asked for through the other workspace's scope. "Not found"
      // and "not yours" are deliberately the same answer.
      expect(await getLeadDetail(otherData, id)).toBeNull();
      expect(await getLeadTimeline(otherData, id)).toEqual([]);
    });

    it("merges every source into one chronological column", async () => {
      // The fixture's own lead is the one with a full graph hanging off it:
      // an activity, a message, an email event, a reply, a meeting and a task.
      const timeline = await getLeadTimeline(data, fixture.ids.leads);
      const kinds = new Set(timeline.map((entry) => entry.kind));

      expect(kinds).toContain("activity");
      expect(kinds).toContain("message");
      expect(kinds).toContain("reply");
      expect(kinds).toContain("email_event");
      expect(kinds).toContain("meeting");
      expect(kinds).toContain("task");
    });

    it("orders the merged timeline newest first", async () => {
      const timeline = await getLeadTimeline(data, fixture.ids.leads);
      const times = timeline.map((entry) => entry.occurredAt.getTime());
      const sorted = [...times].sort((a, b) => b - a);
      expect(times).toEqual(sorted);
    });

    it("gives a lead with no history an empty timeline rather than an error", async () => {
      const id = leadIds.get("noemail");
      if (!id) throw new Error("fixture: missing lead");
      expect(await getLeadTimeline(data, id)).toEqual([]);
    });
  });
});

/**
 * `PLAN.md` §8 Phase 3 Definition of Done, asserted directly.
 *
 * Separated from the suite above because it seeds 10,000 rows and the setup
 * dominates its runtime. The budget is server time — the query, not the render
 * — which is what `LeadPage.elapsedMs` measures.
 */
describe("Definition of Done: 10,000 leads", () => {
  let fixture: WorkspaceFixture;
  let data: ScopedDb;

  const SEEDED = 10_000;
  /** §8 Phase 3. Deliberately the stated number, not a comfortable one. */
  const BUDGET_MS = 300;

  beforeAll(async () => {
    fixture = await seedWorkspace("perf");
    data = scopedDb(fixture.workspaceId, fixture.actor);

    const company = await data.companies.insert({
      name: "Perf Industries",
      domain: "perf.test",
    });
    const tag = await data.tags.insert({ name: "bulk" });

    const stages = ["new", "researching", "ready", "contacted", "replied"] as const;

    // Written in chunks straight through `scopedDb.insertMany`, which is also
    // the path the importer takes — so this seeds the same rows a real 10,000
    // lead CSV would produce, audit rows and all.
    for (let offset = 0; offset < SEEDED; offset += 500) {
      const batch = Array.from({ length: 500 }, (_, i) => {
        const n = offset + i;
        return {
          firstName: `Person${n}`,
          lastName: `Surname${n}`,
          email: `person${n}@perf.test`,
          title: n % 3 === 0 ? "Head of Operations" : "Analyst",
          companyId: company.id,
          stage: stages[n % stages.length],
          source: "csv" as const,
          consentBasis: "legitimate_interest" as const,
          score: n % 100,
        };
      });
      const inserted = await data.leads.insertMany(batch);
      // Tag a tenth of them, so the tag filter has a selective index to use.
      const tagged = inserted.filter((_, i) => i % 10 === 0);
      await data.leadTags.insertMany(
        tagged.map((lead) => ({ leadId: lead.id, tagId: tag.id })),
      );
    }

    // The last thing `runImport` does, and it belongs here for the same reason:
    // without it the planner still believes the table is the size it was before
    // the seed, and picks a shape whose cost grows with the offset — page 199
    // measured 6,000ms against 13ms once the statistics are current. Leaving it
    // out would make this suite assert a state no operator is ever in, since
    // every route that writes leads in bulk refreshes them.
    await refreshLeadStatistics();
  }, 300_000);

  afterAll(async () => {
    await dropWorkspace(fixture.workspaceId);
  });

  it("seeded the leads the assertion needs", async () => {
    expect(await data.leads.count()).toBeGreaterThanOrEqual(SEEDED);
  });

  const cases: { name: string; build: () => LeadQuery }[] = [
    { name: "the unfiltered first page", build: () => query({ perPage: 50 }) },
    { name: "a deep page", build: () => query({ perPage: 50, page: 100 }) },
    { name: "a stage filter", build: () => query({ stage: ["replied"], perPage: 50 }) },
    { name: "a text search", build: () => query({ q: "Surname999", perPage: 50 }) },
    {
      name: "a search that matches many rows",
      build: () => query({ q: "Analyst", perPage: 50 }),
    },
    {
      name: "sorting by name",
      build: () => query({ sort: "name", dir: "asc", perPage: 50 }),
    },
    {
      name: "sorting by company through the join",
      build: () => query({ sort: "company", dir: "asc", perPage: 50 }),
    },
  ];

  for (const { name, build } of cases) {
    it(`paginates ${name} in under ${BUDGET_MS}ms`, async () => {
      // Once to warm the plan cache and the buffer pool, then measured. A
      // cold-cache number would be measuring Docker's disk, not the query.
      await listLeads(data, build());
      const page = await listLeads(data, build());

      expect(page.rows.length).toBeGreaterThan(0);
      expect(page.total).toBeGreaterThan(0);
      expect(page.elapsedMs).toBeLessThan(BUDGET_MS);
    });
  }

  it("does not repeat or lose a row between consecutive pages", async () => {
    // The property the `leads.id` tiebreaker in every ORDER BY exists for.
    // Without it, rows sharing a `created_at` can swap places between two
    // requests: one lead appears on both pages and another appears on neither,
    // and nothing about the output says so.
    const [one, two] = await Promise.all([
      listLeads(data, query({ perPage: 50, page: 1, sort: "score", dir: "desc" })),
      listLeads(data, query({ perPage: 50, page: 2, sort: "score", dir: "desc" })),
    ]);

    // Sorting by score guarantees ties — 10,000 leads over 100 distinct scores.
    const ids = [...one.rows, ...two.rows].map((row) => row.id);
    expect(ids).toHaveLength(100);
    expect(new Set(ids).size).toBe(100);
  });

  it("computes the facet counts inside the budget too", async () => {
    // The stage tabs render with the grid, so their cost is part of what the
    // operator waits for — measuring only the row query would understate it.
    await listLeadFacets(data, query());
    const started = performance.now();
    const facets = await listLeadFacets(data, query());
    const elapsed = performance.now() - started;

    expect(facets.stages["replied"]).toBe(SEEDED / 5);
    expect(elapsed).toBeLessThan(BUDGET_MS);
  });
});
