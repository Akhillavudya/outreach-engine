import { describe, expect, it } from "vitest";

import { checkShape, normaliseRawLead } from "./validate";

/**
 * Phase 2's Definition of Done: "Malformed rows are reported, never silently
 * dropped." These tests are the contract for what counts as malformed and what
 * is merely imperfect.
 */

describe("checkShape", () => {
  it("passes a row that matches the header", () => {
    expect(checkShape(["a", "b"], 2)).toEqual([]);
  });

  it("warns about a short row rather than rejecting it", () => {
    const [issue] = checkShape(["a"], 3);
    expect(issue?.severity).toBe("warning");
    expect(issue?.code).toBe("too_few_columns");
  });

  it("warns about trailing empty cells", () => {
    const [issue] = checkShape(["a", "b", "", ""], 2);
    expect(issue?.severity).toBe("warning");
  });

  it("rejects extra cells that contain data — the row is misaligned", () => {
    const [issue] = checkShape(["a", "b", "surprise"], 2);
    expect(issue?.severity).toBe("error");
    expect(issue?.code).toBe("too_many_columns");
  });
});

describe("normaliseRawLead", () => {
  it("accepts a row with an email alone", () => {
    const result = normaliseRawLead({ email: "Jane@Example.com" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.lead.email).toBe("jane@example.com");
      // The company domain falls back to the email's, so soft dedupe works.
      expect(result.lead.dedupe.email).toBe("jane@example.com");
    }
  });

  it("accepts a name plus a company with no email", () => {
    const result = normaliseRawLead({
      fullName: "Jane Doe",
      company: { name: "Acme", website: "acme.com" },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.lead.firstName).toBe("Jane");
      expect(result.lead.company?.domain).toBe("acme.com");
      expect(result.lead.dedupe.soft).toBe("acme.com|janedoe");
    }
  });

  it("prefers explicit first/last over a full-name column", () => {
    const result = normaliseRawLead({
      firstName: "Jane",
      lastName: "Doe",
      fullName: "Somebody Else",
      email: "j@example.com",
    });
    expect(result.ok && result.lead.firstName).toBe("Jane");
  });

  it("rejects a row that identifies nobody", () => {
    const result = normaliseRawLead({ title: "CEO", city: "Bengaluru" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.map((issue) => issue.code)).toContain("no_identity");
    }
  });

  it("rejects a present-but-malformed email instead of importing without it", () => {
    const result = normaliseRawLead({
      firstName: "Jane",
      email: "jane@@example",
      company: { name: "Acme" },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.map((issue) => issue.code)).toContain("invalid_email");
      // The message must name the offending value so the operator can find it.
      expect(result.issues[0]?.message).toContain("jane@@example");
    }
  });

  it("rejects a LinkedIn URL that is not a profile", () => {
    const result = normaliseRawLead({ linkedinUrl: "https://linkedin.com/feed/" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.map((issue) => issue.code)).toContain("invalid_linkedin");
    }
  });

  it("imports the lead but warns about an unusable phone", () => {
    const result = normaliseRawLead({ email: "j@example.com", phone: "n/a" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.lead.phone).toBeNull();
      expect(result.warnings.map((issue) => issue.code)).toContain("invalid_phone");
    }
  });

  it("imports the lead but warns about an unusable timezone", () => {
    const result = normaliseRawLead({ email: "j@example.com", timezone: "IST" });
    expect(result.ok && result.lead.timezone).toBeNull();
    expect(
      result.ok &&
        result.warnings.map((issue) => issue.code).includes("invalid_timezone"),
    ).toBe(true);
  });

  it("carries shape issues through into the result", () => {
    const carried = checkShape(["a", "b", "data"], 2);
    const result = normaliseRawLead({ email: "j@example.com" }, carried);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.map((issue) => issue.code)).toContain("too_many_columns");
    }
  });

  it("deduplicates tags and drops blanks", () => {
    const result = normaliseRawLead({
      email: "j@example.com",
      tags: ["a", " a ", "", "b"],
    });
    expect(result.ok && result.lead.tags).toEqual(["a", "b"]);
  });

  it("carries the fact fields through to the normalised company", () => {
    const result = normaliseRawLead({
      email: "j@acme.com",
      headline: "helping DTC brands stop leaking revenue at checkout",
      company: {
        name: "Acme",
        domain: "acme.com",
        description: "Headless commerce for mid-market retail.",
        keywords: ["shopify", " shopify ", "", "klaviyo"],
        foundedYear: "2011",
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.lead.headline).toBe(
      "helping DTC brands stop leaking revenue at checkout",
    );
    expect(result.lead.company?.description).toBe(
      "Headless commerce for mid-market retail.",
    );
    expect(result.lead.company?.keywords).toEqual(["shopify", "klaviyo"]);
    expect(result.lead.company?.foundedYear).toBe(2011);
  });

  it("warns and drops an unusable founded year rather than rejecting the prospect", () => {
    const result = normaliseRawLead({
      email: "j@acme.com",
      company: { name: "Acme", foundedYear: "n/a" },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.lead.company?.foundedYear).toBeNull();
    expect(result.warnings.map((issue) => issue.code)).toContain("invalid_founded_year");
  });

  it("reports every reason a row failed, not just the first", () => {
    const result = normaliseRawLead({
      email: "bad@@",
      linkedinUrl: "https://example.com/nope",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const codes = result.issues.map((issue) => issue.code);
      expect(codes).toContain("invalid_email");
      expect(codes).toContain("invalid_linkedin");
      expect(codes).toContain("no_identity");
    }
  });
});
