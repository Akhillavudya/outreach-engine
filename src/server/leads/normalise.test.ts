import { describe, expect, it } from "vitest";

import {
  emailDomain,
  isRoleAddress,
  normaliseDomain,
  normaliseEmail,
  normaliseFoundedYear,
  normaliseLinkedInUrl,
  normalisePhone,
  normaliseTimezone,
  normaliseWebsite,
  softDedupeKey,
  splitFullName,
} from "./normalise";

/**
 * Dedupe is only as good as this file. Every case below is a way the *same*
 * prospect arrives looking different — if any of them survives normalisation
 * unchanged, the unique index stores a second copy and someone gets emailed
 * twice.
 */

describe("normaliseEmail", () => {
  it("folds case and whitespace", () => {
    expect(normaliseEmail("  Ops@Example.COM ")).toBe("ops@example.com");
  });

  it("unwraps a mail-client paste", () => {
    expect(normaliseEmail("Jane Doe <jane@example.com>")).toBe("jane@example.com");
  });

  it.each([
    ["", "empty"],
    ["not-an-email", "no @"],
    ["a@b", "no dot in the domain"],
    ["a@@b.com", "double @"],
    ["a b@example.com", "internal space"],
    ["a@example..com", "empty label"],
    [`${"x".repeat(250)}@example.com`, "over 254 characters"],
  ])("rejects %j (%s)", (input) => {
    expect(normaliseEmail(input)).toBeNull();
  });

  it("returns the domain half", () => {
    expect(emailDomain("jane@sub.example.com")).toBe("sub.example.com");
  });

  it("recognises role addresses", () => {
    expect(isRoleAddress("info@example.com")).toBe(true);
    expect(isRoleAddress("jane@example.com")).toBe(false);
  });
});

describe("normaliseDomain", () => {
  it.each([
    ["https://WWW.Example.com/about?x=1", "example.com"],
    ["example.com", "example.com"],
    ["http://example.com:8080/", "example.com"],
    ["www.example.co.uk", "example.co.uk"],
    ["example.com.", "example.com"],
  ])("%j → %j", (input, expected) => {
    expect(normaliseDomain(input)).toBe(expected);
  });

  it.each(["localhost", "not a domain", "", "http://"])("rejects %j", (input) => {
    expect(normaliseDomain(input)).toBeNull();
  });

  it("builds an absolute website URL", () => {
    expect(normaliseWebsite("Example.com/pricing")).toBe("https://example.com");
  });
});

describe("normaliseLinkedInUrl", () => {
  it("folds the forms of one profile to a single string", () => {
    const canonical = "https://www.linkedin.com/in/jane-doe";
    expect(normaliseLinkedInUrl("linkedin.com/in/jane-doe")).toBe(canonical);
    expect(normaliseLinkedInUrl("https://www.linkedin.com/in/jane-doe/")).toBe(canonical);
    expect(normaliseLinkedInUrl("https://linkedin.com/in/jane-doe?trk=search")).toBe(
      canonical,
    );
    expect(normaliseLinkedInUrl("https://in.linkedin.com/in/Jane-Doe")).toBe(canonical);
  });

  it("keeps company and school profiles distinct from people", () => {
    expect(normaliseLinkedInUrl("linkedin.com/company/acme")).toBe(
      "https://www.linkedin.com/company/acme",
    );
  });

  it.each([
    "https://www.linkedin.com/feed/",
    "https://linkedin.com/search/results/people",
    "https://example.com/in/jane-doe",
    "https://notlinkedin.com/in/jane",
    "jane-doe",
  ])("rejects %j — it does not identify a profile", (input) => {
    expect(normaliseLinkedInUrl(input)).toBeNull();
  });
});

describe("normalisePhone", () => {
  it("keeps digits and a leading plus", () => {
    expect(normalisePhone("+91 98765 43210")).toBe("+919876543210");
    expect(normalisePhone("(020) 7946 0958")).toBe("02079460958");
  });

  it.each(["n/a", "123", "-", `${"9".repeat(16)}`])("rejects %j", (input) => {
    expect(normalisePhone(input)).toBeNull();
  });
});

describe("splitFullName", () => {
  it.each([
    ["Jane Doe", "Jane", "Doe"],
    ["Jane Q. Doe", "Jane", "Q. Doe"],
    ["Doe, Jane", "Jane", "Doe"],
    ["Cher", "Cher", null],
  ])("%j → %j / %j", (input, first, last) => {
    expect(splitFullName(input)).toEqual({ firstName: first, lastName: last });
  });
});

describe("normaliseTimezone", () => {
  it("accepts a real IANA zone", () => {
    expect(normaliseTimezone("Asia/Kolkata")).toBe("Asia/Kolkata");
  });

  it("rejects anything the runtime does not know", () => {
    expect(normaliseTimezone("IST")).toBeNull();
    expect(normaliseTimezone("Mars/Olympus")).toBeNull();
  });
});

describe("softDedupeKey", () => {
  it("is stable across punctuation and case in the name", () => {
    const a = softDedupeKey({
      companyDomain: "example.com",
      firstName: "Jane",
      lastName: "O'Doe",
    });
    const b = softDedupeKey({
      companyDomain: "example.com",
      firstName: "jane",
      lastName: "odoe",
    });
    expect(a).toBe(b);
  });

  it("returns null without a company — a name alone is not evidence", () => {
    expect(
      softDedupeKey({ companyDomain: null, firstName: "Jane", lastName: "Doe" }),
    ).toBeNull();
  });

  it("returns null for a name too short to mean anything", () => {
    expect(
      softDedupeKey({ companyDomain: "example.com", firstName: "J", lastName: null }),
    ).toBeNull();
  });
});

describe("normaliseFoundedYear", () => {
  it("accepts a four-digit year", () => {
    expect(normaliseFoundedYear("1998")).toBe(1998);
  });

  it("accepts the float a spreadsheet made of it", () => {
    expect(normaliseFoundedYear("1998.0")).toBe(1998);
  });

  it("rejects text", () => {
    expect(normaliseFoundedYear("n/a")).toBeNull();
    expect(normaliseFoundedYear("founded 1998")).toBeNull();
  });

  it("rejects a full date, which is not the same claim", () => {
    expect(normaliseFoundedYear("1998-04-02")).toBeNull();
  });

  it("rejects years that cannot be a founding date", () => {
    expect(normaliseFoundedYear("1200")).toBeNull();
    expect(normaliseFoundedYear(String(new Date().getFullYear() + 5))).toBeNull();
  });

  it("allows next year — companies announce slightly ahead of incorporating", () => {
    expect(normaliseFoundedYear(String(new Date().getFullYear() + 1))).not.toBeNull();
  });

  it("treats blank as absent", () => {
    expect(normaliseFoundedYear("")).toBeNull();
    expect(normaliseFoundedYear(null)).toBeNull();
  });
});
