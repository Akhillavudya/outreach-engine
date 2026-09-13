import { describe, expect, it } from "vitest";

import { assembleBrief, renderBrief, resolveConfidence, type BriefInput } from "./brief";

/** A row exactly as a *narrow* export leaves it: addressed, but not personal. */
const mailMergeRow: BriefInput = {
  firstName: "Jane",
  lastName: "Doe",
  title: "Head of Operations",
  headline: null,
  city: "Toronto",
  country: "Canada",
  notes: null,
  company: {
    name: "Northwind Logistics",
    industry: "Logistics",
    sizeBucket: "11-50",
    description: null,
    keywords: null,
    foundedYear: null,
    hiringSignal: null,
    fundingStage: null,
  },
};

function withCompany(patch: Partial<NonNullable<BriefInput["company"]>>): BriefInput {
  return {
    ...mailMergeRow,
    company: { ...mailMergeRow.company!, ...patch },
  };
}

describe("founder signals", () => {
  it("opens the gate on a hiring signal alone", () => {
    // The whole point of the column. A bought list has title, company,
    // industry and size; only a human who went and looked knows they are
    // hiring two AI engineers, and that one fact is what makes the email
    // timely rather than merely addressed.
    const brief = assembleBrief(withCompany({ hiringSignal: "two AI engineers" }));

    expect(brief.tier).toBe("high");
    expect(brief.specificFacts.map((f) => f.key)).toContain("hiring");
    expect(brief.missingContext).toEqual([]);
  });

  it("opens the gate on stage alone", () => {
    const brief = assembleBrief(withCompany({ fundingStage: "seed, raised March 2026" }));

    expect(brief.tier).toBe("high");
    expect(brief.specificFacts.map((f) => f.key)).toContain("funding");
  });

  it("renders both without a [generic] marker", () => {
    const rendered = renderBrief(
      assembleBrief(
        withCompany({ hiringSignal: "first data hire", fundingStage: "bootstrapped" }),
      ),
    );

    expect(rendered).toContain("What they are hiring for: first data hire");
    expect(rendered).toContain("Stage / funding: bootstrapped");
    // A specific fact carrying the generic warning would tell the model not to
    // build on the one thing it should build on.
    for (const line of rendered.split("\n")) {
      if (line.includes("hiring for") || line.includes("Stage / funding")) {
        expect(line).not.toContain("[generic");
      }
    }
  });

  it("puts hiring before the other specific facts", () => {
    // Order is the only steer the model gets about which fact to lead with,
    // and hiring is the one that earns a reply.
    const brief = assembleBrief(
      withCompany({
        hiringSignal: "two AI engineers",
        description: "a payments API",
        foundedYear: 2024,
      }),
    );

    expect(brief.specificFacts[0]?.key).toBe("hiring");
  });
});

describe("assembleBrief tiering", () => {
  it("tiers a full-looking row low when nothing on it is specific", () => {
    // This is the whole point. Title, company, industry, size and location are
    // all present — and all of them are on every row of any export.
    const brief = assembleBrief(mailMergeRow);

    expect(brief.facts.length).toBe(5);
    expect(brief.specificFacts).toEqual([]);
    expect(brief.tier).toBe("low");
  });

  it("opens the gate on a technology the company actually uses", () => {
    const brief = assembleBrief(withCompany({ keywords: ["shopify", "klaviyo"] }));
    expect(brief.tier).toBe("high");
    expect(brief.specificFacts.map((f) => f.key)).toEqual(["keywords"]);
  });

  it("opens the gate on a company description", () => {
    expect(assembleBrief(withCompany({ description: "Headless commerce." })).tier).toBe(
      "high",
    );
  });

  it("opens the gate on a founding year", () => {
    expect(assembleBrief(withCompany({ foundedYear: 2011 })).tier).toBe("high");
  });

  it("opens the gate on the prospect's own headline", () => {
    const brief = assembleBrief({ ...mailMergeRow, headline: "fixing checkout leaks" });
    expect(brief.tier).toBe("high");
  });

  it("opens the gate on notes the operator pasted — §6's human-in-the-loop", () => {
    const brief = assembleBrief({ ...mailMergeRow, notes: "Posted about hiring 3 CSRs" });
    expect(brief.tier).toBe("high");
  });

  it("stays low without a title, however specific the rest is", () => {
    const brief = assembleBrief({
      ...withCompany({ keywords: ["shopify"] }),
      title: null,
    });
    expect(brief.tier).toBe("low");
    expect(brief.missingContext.join(" ")).toContain("job title");
  });

  it("stays low without a company", () => {
    const brief = assembleBrief({ ...mailMergeRow, company: null });
    expect(brief.tier).toBe("low");
    expect(brief.missingContext.join(" ")).toContain("company name");
  });

  it("ignores blank and whitespace-only values", () => {
    const brief = assembleBrief(withCompany({ description: "   ", keywords: ["", " "] }));
    expect(brief.specificFacts).toEqual([]);
    expect(brief.tier).toBe("low");
  });

  it("tells the operator what to paste when nothing is specific", () => {
    const brief = assembleBrief(mailMergeRow);
    expect(brief.missingContext).toHaveLength(1);
    expect(brief.missingContext[0]).toContain("notes");
  });

  it("says nothing is missing once the gate is open", () => {
    expect(assembleBrief(withCompany({ foundedYear: 2011 })).missingContext).toEqual([]);
  });
});

describe("renderBrief", () => {
  it("marks generic facts so the model does not build on them alone", () => {
    const rendered = renderBrief(assembleBrief(mailMergeRow));
    expect(rendered).toContain("[generic");
    expect(rendered).toContain("Job title: Head of Operations");
  });

  it("leaves specific facts unmarked", () => {
    const rendered = renderBrief(assembleBrief(withCompany({ foundedYear: 2011 })));
    const foundedLine = rendered
      .split("\n")
      .find((line) => line.startsWith("- Founded:"));
    expect(foundedLine).toBe("- Founded: 2011");
  });

  it("says so plainly when there is nothing at all", () => {
    const brief = assembleBrief({
      firstName: null,
      lastName: null,
      title: null,
      headline: null,
      city: null,
      country: null,
      notes: null,
      company: null,
    });
    expect(renderBrief(brief)).toBe("(no information available)");
  });
});

describe("resolveConfidence", () => {
  it("lets the model downgrade — it has read the text and the gate has not", () => {
    expect(resolveConfidence("high", "low")).toBe("low");
  });

  it("never lets the model upgrade past the gate", () => {
    // A gate the generated text can talk its way past is not a gate.
    expect(resolveConfidence("low", "high")).toBe("low");
  });

  it("agrees when both agree", () => {
    expect(resolveConfidence("high", "high")).toBe("high");
    expect(resolveConfidence("low", "low")).toBe("low");
  });
});
