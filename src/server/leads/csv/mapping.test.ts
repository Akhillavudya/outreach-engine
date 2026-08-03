import { describe, expect, it } from "vitest";

import { autoMapColumns, mapRecord, mappingProblems, normaliseHeader } from "./mapping";
import type { ColumnMapping } from "./mapping";

describe("normaliseHeader", () => {
  it("reduces the spellings of one header to a single key", () => {
    for (const header of ["Company Name", "company_name", "COMPANY-NAME"]) {
      expect(normaliseHeader(header)).toBe("companyname");
    }
  });
});

describe("autoMapColumns", () => {
  it("recognises a typical export", () => {
    expect(
      autoMapColumns(["First Name", "Last Name", "Email", "Job Title", "Company"]),
    ).toEqual(["firstName", "lastName", "email", "title", "companyName"]);
  });

  it("ignores columns it does not recognise", () => {
    expect(autoMapColumns(["Email", "Lead Score", "Internal Ref"])).toEqual([
      "email",
      "ignore",
      "ignore",
    ]);
  });

  it("ignores a blank header", () => {
    expect(autoMapColumns(["Email", "", "  "])).toEqual(["email", "ignore", "ignore"]);
  });

  it("claims each field once, so a duplicate column does not overwrite the first", () => {
    // Both "Name" and "Full Name" want `fullName`; only the first gets it.
    expect(autoMapColumns(["Name", "Full Name", "Email"])).toEqual([
      "fullName",
      "ignore",
      "email",
    ]);
  });
});

describe("mappingProblems", () => {
  it("passes a mapping with an email", () => {
    expect(mappingProblems(["email", "ignore"])).toEqual([]);
  });

  it("passes a mapping with a name and a company", () => {
    expect(mappingProblems(["firstName", "companyName"])).toEqual([]);
  });

  it("flags a mapping that cannot identify anybody", () => {
    expect(mappingProblems(["title", "city"])).toHaveLength(1);
  });

  it("warns when full name and first/last are both mapped", () => {
    const problems = mappingProblems(["email", "fullName", "firstName"]);
    expect(problems.some((problem) => problem.includes("Full name"))).toBe(true);
  });
});

describe("mapRecord", () => {
  const mapping: ColumnMapping = [
    "firstName",
    "email",
    "companyName",
    "companyWebsite",
    "tags",
    "ignore",
  ];

  it("projects cells onto the fields they were mapped to", () => {
    const lead = mapRecord(
      {
        line: 7,
        cells: ["Jane", "jane@acme.com", "Acme", "acme.com", "a;b, c", "secret"],
      },
      mapping,
      "leads.csv:7",
    );

    expect(lead.firstName).toBe("Jane");
    expect(lead.email).toBe("jane@acme.com");
    expect(lead.company).toEqual({ name: "Acme", website: "acme.com" });
    expect(lead.tags).toEqual(["a", "b", "c"]);
    expect(lead.sourceDetail).toBe("leads.csv:7");
  });

  it("treats a blank cell as absent rather than as an empty string", () => {
    const lead = mapRecord({ line: 2, cells: ["  ", "jane@acme.com"] }, mapping, "f:2");
    expect(lead.firstName).toBeUndefined();
  });

  it("omits the company entirely when no company column had a value", () => {
    const lead = mapRecord({ line: 2, cells: ["Jane", "jane@acme.com"] }, mapping, "f:2");
    expect(lead.company).toBeUndefined();
  });

  it("tolerates a row shorter than the mapping", () => {
    const lead = mapRecord({ line: 2, cells: ["Jane"] }, mapping, "f:2");
    expect(lead.firstName).toBe("Jane");
    expect(lead.email).toBeUndefined();
  });
});

describe("the fields §6's confidence gate counts", () => {
  it("gives Headline its own field instead of letting Title claim it", () => {
    // Both columns appear in a wide Apollo export. Before this, "headline" was
    // an alias of `title` and the two fought for one slot.
    expect(autoMapColumns(["Email", "Title", "Headline"])).toEqual([
      "email",
      "title",
      "headline",
    ]);
  });

  it("maps the wide export's company fact columns", () => {
    expect(
      autoMapColumns(["Email", "Keywords", "Short Description", "Founded Year"]),
    ).toEqual(["email", "companyKeywords", "companyDescription", "companyFoundedYear"]);
  });

  it("leaves Notes holding the ambiguous spellings it already claimed", () => {
    // Both feed the brief as specific facts, so there is nothing to win by
    // taking "Description" off `notes` — only a regression to cause.
    expect(autoMapColumns(["Email", "Description"])).toEqual(["email", "notes"]);
  });

  it("splits keywords on the separators exports actually use", () => {
    const lead = mapRecord(
      { line: 2, cells: ["jane@acme.com", "shopify; klaviyo, headless"] },
      ["email", "companyKeywords"],
      "f:2",
    );
    expect(lead.company?.keywords).toEqual(["shopify", "klaviyo", "headless"]);
  });

  it("passes the founded year through as the raw cell for the validator to judge", () => {
    const lead = mapRecord(
      { line: 2, cells: ["jane@acme.com", "n/a"] },
      ["email", "companyFoundedYear"],
      "f:2",
    );
    expect(lead.company?.foundedYear).toBe("n/a");
  });
});

describe("rawContext", () => {
  it("is never auto-mapped — keeping a column is an explicit choice", () => {
    expect(autoMapColumns(["Email", "Anything At All"])).toEqual(["email", "ignore"]);
  });

  it("keys kept columns by their header name", () => {
    const lead = mapRecord(
      { line: 2, cells: ["jane@acme.com", "Acme", "Series B, 40 staff"] },
      ["email", "companyName", "rawContext"],
      "f:2",
      ["Email", "Company", "Funding Notes"],
    );
    expect(lead.raw).toEqual({ "Funding Notes": "Series B, 40 staff" });
  });

  it("falls back to the column position when the header is blank", () => {
    const lead = mapRecord(
      { line: 2, cells: ["jane@acme.com", "kept"] },
      ["email", "rawContext"],
      "f:2",
      ["Email", "  "],
    );
    expect(lead.raw).toEqual({ "column 2": "kept" });
  });

  it("keeps nothing when no column was marked as context", () => {
    const lead = mapRecord(
      { line: 2, cells: ["jane@acme.com", "dropped"] },
      ["email", "ignore"],
      "f:2",
      ["Email", "Internal Ref"],
    );
    expect(lead.raw).toBeUndefined();
  });
});
