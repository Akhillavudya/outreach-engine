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
