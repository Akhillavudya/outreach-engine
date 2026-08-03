import { describe, expect, it } from "vitest";

import { PromptError, renderTemplate } from "./prompts";

const declared = [{ name: "firstName" }, { name: "company" }, { name: "brief" }];

describe("renderTemplate", () => {
  it("substitutes declared placeholders", () => {
    expect(
      renderTemplate("Hi {{firstName}} at {{company}}.", declared, {
        firstName: "Jane",
        company: "Acme",
        brief: "-",
      }),
    ).toBe("Hi Jane at Acme.");
  });

  it("tolerates inner whitespace", () => {
    expect(
      renderTemplate("Hi {{ firstName }}.", declared, {
        firstName: "Jane",
        company: "Acme",
        brief: "-",
      }),
    ).toBe("Hi Jane.");
  });

  it("substitutes every occurrence, not just the first", () => {
    expect(
      renderTemplate("{{company}} — {{company}}", declared, {
        firstName: "Jane",
        company: "Acme",
        brief: "-",
      }),
    ).toBe("Acme — Acme");
  });

  it("leaves a template with no placeholders alone", () => {
    expect(renderTemplate("no variables here", declared, {})).toBe("no variables here");
  });

  it("refuses a misspelled placeholder instead of rendering it blank", () => {
    // The whole point: {{compnay}} rendering as "" produces a grammatical,
    // confident, wrong email sent to a stranger under the operator's name.
    const error = (() => {
      try {
        renderTemplate("Hi {{compnay}}", declared, { compnay: "Acme" });
        return null;
      } catch (cause) {
        return cause;
      }
    })();

    expect(error).toBeInstanceOf(PromptError);
    expect((error as PromptError).kind).toBe("undeclared_variable");
    expect((error as PromptError).message).toContain("{{compnay}}");
  });

  it("names every undeclared placeholder at once, not one per run", () => {
    try {
      renderTemplate("{{a}} {{b}}", declared, {});
      expect.unreachable();
    } catch (cause) {
      expect((cause as PromptError).message).toContain("{{a}}");
      expect((cause as PromptError).message).toContain("{{b}}");
    }
  });

  it("refuses a declared variable with no value", () => {
    try {
      renderTemplate("Hi {{firstName}}", declared, { company: "Acme" });
      expect.unreachable();
    } catch (cause) {
      expect((cause as PromptError).kind).toBe("missing_value");
    }
  });

  it("accepts an empty string as a value — absent and blank are different", () => {
    // The caller decides what "no facts" renders as. This layer must not
    // second-guess a deliberate empty value.
    expect(renderTemplate("[{{brief}}]", declared, { brief: "" })).toBe("[]");
  });

  it("does not substitute a value that itself looks like a placeholder", () => {
    // A lead whose notes contain "{{company}}" must not cause a second pass.
    expect(
      renderTemplate("{{brief}}", declared, { brief: "{{firstName}}" }),
    ).toBe("{{firstName}}");
  });
});
