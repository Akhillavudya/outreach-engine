import { describe, expect, it } from "vitest";

import { parseGenerationOutput, repairInstruction, stripCodeFence } from "./output";

const valid = {
  subject: "checkout leaks",
  body: "Hi Jane,\n\nShort note.\n\nAkhil",
  personalisationHook: "uses Shopify + Klaviyo",
  confidence: "high",
  missingContext: [],
};

describe("stripCodeFence", () => {
  it("unwraps a ```json fence", () => {
    expect(stripCodeFence('```json\n{"a":1}\n```')).toBe('{"a":1}');
  });

  it("unwraps a bare ``` fence", () => {
    expect(stripCodeFence('```\n{"a":1}\n```')).toBe('{"a":1}');
  });

  it("leaves unfenced JSON alone", () => {
    expect(stripCodeFence('{"a":1}')).toBe('{"a":1}');
  });

  it("does not strip backticks that appear inside the content", () => {
    expect(stripCodeFence('{"a":"use `npm run dev`"}')).toBe('{"a":"use `npm run dev`"}');
  });
});

describe("parseGenerationOutput", () => {
  it("parses a well-formed reply", () => {
    const result = parseGenerationOutput(JSON.stringify(valid));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.output.subject).toBe("checkout leaks");
    expect(result.output.confidence).toBe("high");
  });

  it("parses a fenced reply without needing a repair retry", () => {
    // A fenced object is a correct answer wrapped in a presentation habit;
    // spending a second model call on it would be waste.
    const result = parseGenerationOutput("```json\n" + JSON.stringify(valid) + "\n```");
    expect(result.ok).toBe(true);
  });

  it("folds the operator prompt's reason_if_low into missingContext", () => {
    const result = parseGenerationOutput(
      JSON.stringify({
        subject: "s",
        body: "b",
        confidence: "low",
        reason_if_low: "no company name",
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.output.missingContext).toEqual(["no company name"]);
  });

  it("trims whitespace the model left around the text", () => {
    const result = parseGenerationOutput(
      JSON.stringify({ ...valid, subject: "  spaced  ", body: "\n\nbody\n" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.output.subject).toBe("spaced");
    expect(result.output.body).toBe("body");
  });

  it("defaults a missing personalisationHook rather than failing on it", () => {
    const { personalisationHook: _omitted, ...withoutHook } = valid;
    const result = parseGenerationOutput(JSON.stringify(withoutHook));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.output.personalisationHook).toBe("");
  });

  it("reports invalid JSON as a reason, not a throw", () => {
    const result = parseGenerationOutput("Sure! Here is your email:");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain("not valid JSON");
  });

  it("rejects an empty subject — that is not a usable email", () => {
    const result = parseGenerationOutput(JSON.stringify({ ...valid, subject: "" }));
    expect(result.ok).toBe(false);
  });

  it("rejects a confidence value outside the enum", () => {
    const result = parseGenerationOutput(
      JSON.stringify({ ...valid, confidence: "medium" }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain("confidence");
  });

  it("names every problem at once so one repair can fix them all", () => {
    const result = parseGenerationOutput(JSON.stringify({ confidence: "high" }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain("subject");
    expect(result.reason).toContain("body");
  });
});

describe("repairInstruction", () => {
  it("quotes the actual complaint and the actual reply", () => {
    // A model told "return valid JSON" often returns the same object again.
    const instruction = repairInstruction(
      "confidence: invalid enum",
      '{"confidence":"medium"}',
    );
    expect(instruction).toContain("confidence: invalid enum");
    expect(instruction).toContain('{"confidence":"medium"}');
    expect(instruction).toContain("missingContext");
  });
});
