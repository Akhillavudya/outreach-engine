import { describe, expect, it } from "vitest";

import {
  fieldsUsed,
  MergeFieldError,
  mergeValuesFor,
  renderMergeTemplate,
  validateTemplate,
} from "./merge";

const values = {
  firstName: "Priya",
  lastName: "Nair",
  company: "Northwind Studio",
  title: null,
};

describe("renderMergeTemplate", () => {
  it("substitutes known fields", () => {
    expect(renderMergeTemplate("Hi {{firstName}} at {{company}},", values)).toBe(
      "Hi Priya at Northwind Studio,",
    );
  });

  it("tolerates whitespace inside the braces", () => {
    expect(renderMergeTemplate("Hi {{ firstName }},", values)).toBe("Hi Priya,");
  });

  it("falls back rather than failing when a value is missing", () => {
    // The whole reason this is not `renderTemplate` from `ai/prompts.ts`: a
    // follow-up that cannot render is a follow-up that silently never happens.
    expect(renderMergeTemplate("Hi {{firstName}},", { firstName: null })).toBe(
      "Hi there,",
    );
  });

  it("prefers an explicit fallback over the field's default", () => {
    expect(renderMergeTemplate("Hi {{firstName|friend}},", {})).toBe("Hi friend,");
  });

  it("accepts an explicitly empty fallback", () => {
    expect(renderMergeTemplate("{{title|}}Priya", {})).toBe("Priya");
  });

  it("treats a blank value as missing", () => {
    expect(renderMergeTemplate("Hi {{firstName}},", { firstName: "   " })).toBe(
      "Hi there,",
    );
  });

  it("leaves a field with no default and no fallback empty", () => {
    expect(renderMergeTemplate("Role: {{title}}", values)).toBe("Role: ");
  });

  it("throws on an unknown field", () => {
    // `{{compnay}}` must never render as nothing and produce a grammatical,
    // confident, wrong email.
    expect(() => renderMergeTemplate("Hi {{compnay}}", values)).toThrow(MergeFieldError);
  });

  it("names every unknown field in the error", () => {
    try {
      renderMergeTemplate("{{compnay}} {{revenue}}", values);
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(MergeFieldError);
      expect((error as MergeFieldError).unknownFields).toEqual(["compnay", "revenue"]);
    }
  });

  it("leaves a template with no placeholders alone", () => {
    expect(renderMergeTemplate("Plain text.", values)).toBe("Plain text.");
  });
});

describe("validateTemplate", () => {
  it("accepts every declared field", () => {
    expect(validateTemplate("{{firstName}} {{senderEmail}}")).toEqual({ ok: true });
  });

  it("rejects a typo and says what is allowed", () => {
    const check = validateTemplate("{{compnay}}");
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.unknownFields).toEqual(["compnay"]);
      expect(check.message).toContain("companyDomain");
    }
  });
});

describe("fieldsUsed", () => {
  it("lists each field once, in order", () => {
    expect(fieldsUsed("{{firstName}} {{company}} {{firstName}}")).toEqual([
      "firstName",
      "company",
    ]);
  });
});

describe("mergeValuesFor", () => {
  it("joins the name parts", () => {
    const built = mergeValuesFor({
      lead: {
        firstName: "Priya",
        lastName: "Nair",
        title: "Founder",
        city: null,
        country: null,
      },
      company: { name: "Northwind Studio", domain: "northwind.studio" },
      sender: { name: "Akhil", email: "akhil@example.com" },
    });

    expect(built["fullName"]).toBe("Priya Nair");
    expect(built["companyDomain"]).toBe("northwind.studio");
  });

  it("leaves the name null when both parts are missing, so the fallback applies", () => {
    const built = mergeValuesFor({
      lead: { firstName: null, lastName: null, title: null, city: null, country: null },
      company: null,
      sender: null,
    });

    expect(built["fullName"]).toBeNull();
    expect(renderMergeTemplate("Hi {{fullName}},", built)).toBe("Hi there,");
  });

  it("carries the booking link through when one was built", () => {
    const built = mergeValuesFor({
      lead: { firstName: "Sam", lastName: null, title: null, city: null, country: null },
      company: null,
      sender: null,
      bookingLink: "https://cal.com/akhil/30min?email=sam%40acme.com",
    });

    expect(renderMergeTemplate("Grab a slot: {{bookingLink}}", built)).toBe(
      "Grab a slot: https://cal.com/akhil/30min?email=sam%40acme.com",
    );
  });

  it("renders {{bookingLink}} as nothing when no link is configured", () => {
    // §8 Phase 8: a step written before the link was set sends without it
    // rather than failing. A missing merge *value* never breaks a send — only
    // an unknown merge *field* does.
    const built = mergeValuesFor({
      lead: { firstName: "Sam", lastName: null, title: null, city: null, country: null },
      company: null,
      sender: null,
      bookingLink: null,
    });

    expect(built["bookingLink"]).toBeNull();
    expect(renderMergeTemplate("Book here: {{bookingLink}}", built)).toBe("Book here: ");
  });
});
