import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { scopedDb, type ScopedDb } from "@/server/db/scoped";
import { autoMapColumns } from "@/server/leads/csv/mapping";
import { previewImport } from "@/server/leads/import/preview";
import {
  runImport,
  storedErrorsSchema,
  type ImportSettings,
} from "@/server/leads/import/run";
import { hashEmail } from "@/server/leads/suppression";

import { dropWorkspace, seedWorkspace, type WorkspaceFixture } from "./fixtures";

const { sql } = await import("@/server/db");

/**
 * Phase 2 Definition of Done — `PLAN.md` §8:
 *
 *   "Importing the same 500-row CSV twice creates 500 leads and reports 500
 *    duplicates. Malformed rows are reported, never silently dropped."
 *
 * Both halves are asserted literally, against a real Postgres, with the real
 * unique indexes doing the work.
 *
 * Verification is disabled throughout (`verifier: null`). It is the only step
 * that would touch the network, and the DNS verifier has its own hermetic unit
 * tests — an integration test that made 500 live MX lookups would be slow and
 * would fail on a train.
 */

const HEADERS = "First Name,Last Name,Email,Job Title,Company,Website";

function buildCsv(rowCount: number): string {
  const rows = [HEADERS];
  for (let i = 0; i < rowCount; i += 1) {
    rows.push(
      `Person${i},Surname${i},person${i}@company${i}.test,Head of Ops,Company ${i},company${i}.test`,
    );
  }
  return rows.join("\n");
}

/** Creates the `imports` row the runner expects, exactly as the upload action does. */
async function stageImport(
  data: ScopedDb,
  csv: string,
  filename: string,
  overrides: Partial<ImportSettings> = {},
): Promise<string> {
  const headers = (csv.split("\n")[0] ?? "").split(",");
  const settings: ImportSettings = {
    columns: autoMapColumns(headers),
    headers,
    verifyEmails: false,
    tags: [],
    ...overrides,
  };

  const row = await data.imports.insert(
    {
      filename,
      rawCsv: csv,
      rowCount: csv.split("\n").length - 1,
      mapping: settings,
      status: "pending",
    },
    "import.upload",
  );
  return row.id;
}

let fixture: WorkspaceFixture;
let data: ScopedDb;

beforeAll(async () => {
  fixture = await seedWorkspace("import");
  data = scopedDb(fixture.workspaceId, fixture.actor);
});

afterAll(async () => {
  await dropWorkspace(fixture.workspaceId);
  await sql.end({ timeout: 5 });
});

describe("the Definition of Done", () => {
  const csv = buildCsv(500);
  let leadsBefore = 0;

  it("creates 500 leads on the first run", async () => {
    leadsBefore = await data.leads.count();

    const importId = await stageImport(data, csv, "five-hundred.csv");
    const summary = await runImport(data, importId, { verifier: null });

    expect(summary.status).toBe("completed");
    expect(summary.rowCount).toBe(500);
    expect(summary.createdCount).toBe(500);
    expect(summary.duplicateCount).toBe(0);
    expect(summary.errorCount).toBe(0);
    expect(await data.leads.count()).toBe(leadsBefore + 500);
  });

  it("reports 500 duplicates and creates nothing on the second run", async () => {
    const importId = await stageImport(data, csv, "five-hundred.csv");
    const summary = await runImport(data, importId, { verifier: null });

    expect(summary.createdCount).toBe(0);
    expect(summary.duplicateCount).toBe(500);
    expect(await data.leads.count()).toBe(leadsBefore + 500);
  });

  it("names every duplicate in the downloadable report", async () => {
    const rows = await data.imports.findMany({
      orderBy: (t) => t.createdAt,
    });
    const second = rows.at(-1);
    const stored = storedErrorsSchema.parse(second?.errors);

    expect(stored.issues).toHaveLength(500);
    expect(stored.issues.every((issue) => issue.kind === "duplicate")).toBe(true);
    expect(second?.errorReportUrl).toContain("/errors");
  });

  it("creates one company per distinct domain, not one per lead", async () => {
    // 500 rows, 500 distinct domains — but re-importing must not double them.
    const companies = await data.companies.count();
    const importId = await stageImport(data, csv, "again.csv");
    await runImport(data, importId, { verifier: null });
    expect(await data.companies.count()).toBe(companies);
  });
});

describe("malformed rows are reported, never silently dropped", () => {
  it("accounts for every row exactly once", async () => {
    const csv = [
      HEADERS,
      "Good,Person,good@example.test,CEO,Good Co,good.test",
      "Bad,Email,not-an-email,CTO,Bad Co,bad.test",
      "No,Identity,,Analyst,,",
      "Ragged,Row,ragged@example.test,CFO,Ragged Co,ragged.test,EXTRA",
      "Warned,Person,warned@example.test,COO,Warn Co,warn.test",
    ].join("\n");

    const importId = await stageImport(data, csv, "messy.csv");
    const summary = await runImport(data, importId, { verifier: null });

    expect(summary.rowCount).toBe(5);
    // good + warned import; bad email, no identity and the misaligned row do not.
    expect(summary.createdCount).toBe(2);
    expect(summary.errorCount).toBe(3);
    expect(
      summary.createdCount +
        summary.errorCount +
        summary.duplicateCount +
        summary.suppressedCount,
    ).toBe(summary.rowCount);

    const row = await data.imports.findById(importId);
    const stored = storedErrorsSchema.parse(row?.errors);
    const invalidLines = stored.issues
      .filter((issue) => issue.kind === "invalid")
      .map((issue) => issue.line)
      .sort((a, b) => a - b);

    // Physical line numbers, so the operator can open the file and find them.
    expect(invalidLines).toEqual([3, 4, 5]);
    expect(stored.issues.some((issue) => issue.detail.includes("not-an-email"))).toBe(
      true,
    );
  });

  it("clears the stored file once the run is over", async () => {
    // §3.2: the raw CSV holds a copy of every address in it, and a lead
    // deletion cannot reach into that column.
    const importId = await stageImport(
      data,
      `${HEADERS}\nA,B,clear@example.test,X,Co,co.test`,
      "transient.csv",
    );
    await runImport(data, importId, { verifier: null });
    const row = await data.imports.findById(importId);
    expect(row?.rawCsv).toBeNull();
    expect(row?.status).toBe("completed");
  });
});

describe("dedupe", () => {
  it("treats the same address in different casing as one lead", async () => {
    const csv = [
      HEADERS,
      "Case,One,Mixed.Case@Example.test,CEO,Case Co,case.test",
      "Case,Two,mixed.case@example.test,CTO,Case Co,case.test",
    ].join("\n");

    const summary = await runImport(data, await stageImport(data, csv, "casing.csv"), {
      verifier: null,
    });
    expect(summary.createdCount).toBe(1);
    expect(summary.duplicateCount).toBe(1);
  });

  it("treats LinkedIn URLs differing only by tracking parameters as one lead", async () => {
    const csv = [
      "First Name,Company,LinkedIn",
      "Jane,Acme,https://www.linkedin.com/in/jane-dedupe/",
      "Jane,Acme,https://linkedin.com/in/jane-dedupe?trk=search",
    ].join("\n");

    const summary = await runImport(data, await stageImport(data, csv, "linkedin.csv"), {
      verifier: null,
    });
    expect(summary.createdCount).toBe(1);
    expect(summary.duplicateCount).toBe(1);
  });

  /**
   * §4's third key. It must behave the opposite way to the other two: both
   * people are imported, and the operator is told to look — because the system
   * cannot tell two colleagues who share a name from one person entered twice
   * under different addresses, and only one of those is a mistake.
   */
  describe("the soft key — same name, same company", () => {
    const csv = [
      HEADERS,
      "Priya,Sharma,priya.sharma@softco.test,CFO,Soft Co,softco.test",
      "Priya,Sharma,p.sharma@softco.test,Analyst,Soft Co,softco.test",
    ].join("\n");

    it("imports both and flags the second rather than rejecting it", async () => {
      const summary = await runImport(data, await stageImport(data, csv, "soft.csv"), {
        verifier: null,
      });

      expect(summary.createdCount).toBe(2);
      expect(summary.duplicateCount).toBe(0);
      expect(summary.possibleDuplicateCount).toBe(1);
    });

    it("names the flagged row in the downloadable report", async () => {
      const rows = await data.imports.findMany({
        where: (t) => eq(t.filename, "soft.csv"),
      });
      const stored = storedErrorsSchema.parse(rows.at(-1)?.errors);
      const flagged = stored.issues.filter(
        (issue) => issue.kind === "possible_duplicate",
      );

      // Line 3, not just a count of 1 — a tally the operator cannot trace back
      // to a row is not something they can act on.
      expect(flagged).toHaveLength(1);
      expect(flagged[0]?.line).toBe(3);
      expect(flagged[0]?.email).toBe("p.sharma@softco.test");
    });

    it("flags a match against leads already in the database, not just in-file", async () => {
      const later = [
        HEADERS,
        "Priya,Sharma,priya.s@softco.test,VP,Soft Co,softco.test",
      ].join("\n");

      const summary = await runImport(
        data,
        await stageImport(data, later, "soft-again.csv"),
        { verifier: null },
      );

      expect(summary.createdCount).toBe(1);
      expect(summary.possibleDuplicateCount).toBe(1);
    });

    it("does not flag the same name at a different company", async () => {
      const other = [
        HEADERS,
        "Priya,Sharma,priya@otherco.test,CFO,Other Co,otherco.test",
      ].join("\n");

      const summary = await runImport(
        data,
        await stageImport(data, other, "soft-other.csv"),
        { verifier: null },
      );

      expect(summary.createdCount).toBe(1);
      expect(summary.possibleDuplicateCount).toBe(0);
    });
  });
});

describe("suppression is checked at import time (§3.2)", () => {
  it("refuses a suppressed address without creating a lead", async () => {
    const email = "unsubscribed@example.test";
    await data.suppressions.insert({
      emailHash: hashEmail(email),
      domain: "example.test",
      reason: "unsubscribed",
    });

    const csv = [HEADERS, `Sup,Pressed,${email},CEO,Sup Co,sup.test`].join("\n");
    const importId = await stageImport(data, csv, "suppressed.csv");
    const summary = await runImport(data, importId, { verifier: null });

    expect(summary.createdCount).toBe(0);
    expect(summary.suppressedCount).toBe(1);
    // Counted apart from errors: the row was fine, the system refused it.
    expect(summary.errorCount).toBe(0);

    const row = await data.imports.findById(importId);
    const stored = storedErrorsSchema.parse(row?.errors);
    expect(stored.issues[0]?.kind).toBe("suppressed");
  });
});

describe("the preview matches what the run then does", () => {
  it("predicts new, duplicate and invalid counts exactly", async () => {
    const csv = [
      HEADERS,
      "Pre,One,preview1@preview.test,CEO,Preview Co,preview.test",
      "Pre,Two,preview2@preview.test,CTO,Preview Co,preview.test",
      "Pre,Bad,broken@@,CFO,Preview Co,preview.test",
    ].join("\n");

    const headers = HEADERS.split(",");
    const preview = await previewImport(data, {
      csv,
      filename: "preview.csv",
      mapping: autoMapColumns(headers),
    });

    expect(preview.counts).toMatchObject({
      total: 3,
      new: 2,
      duplicate: 0,
      invalid: 1,
    });

    const summary = await runImport(data, await stageImport(data, csv, "preview.csv"), {
      verifier: null,
    });

    expect(summary.createdCount).toBe(preview.counts.new);
    expect(summary.errorCount).toBe(preview.counts.invalid);
  });

  it("reports a previously imported row as a duplicate on the next preview", async () => {
    const csv = [
      HEADERS,
      "Pre,One,preview1@preview.test,CEO,Preview Co,preview.test",
    ].join("\n");

    const preview = await previewImport(data, {
      csv,
      filename: "preview.csv",
      mapping: autoMapColumns(HEADERS.split(",")),
    });

    expect(preview.counts.duplicate).toBe(1);
    expect(preview.counts.new).toBe(0);
    expect(preview.sample[0]?.duplicateOn).toBe("email");
  });
});

describe("tags", () => {
  it("applies the import's tags to every lead it creates", async () => {
    const csv = [HEADERS, "Tag,Ged,tagged@tags.test,CEO,Tag Co,tags.test"].join("\n");
    const importId = await stageImport(data, csv, "tags.csv", {
      tags: ["q3-list", "Bengaluru"],
    });
    await runImport(data, importId, { verifier: null });

    const created = await data.leads.findFirst({
      where: (t) => eq(t.email, "tagged@tags.test"),
    });
    expect(created).toBeDefined();

    const links = await data.leadTags.findMany({
      where: (t) => eq(t.leadId, created?.id ?? ""),
    });
    expect(links).toHaveLength(2);
  });
});
