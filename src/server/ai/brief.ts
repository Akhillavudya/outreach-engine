/**
 * The research brief and the confidence gate — `PLAN.md` §6.
 *
 * §6: the brief is "assembled from stored fields only… **The service never
 * fetches a LinkedIn profile.** If the operator wants profile context, they
 * paste it into the lead's notes field — that's the human-in-the-loop
 * boundary." Nothing in this file performs I/O of any kind; it is a pure
 * function from rows to a brief, which is also what makes the gate testable.
 *
 * ## Why facts are tiered
 *
 * §6 blocks auto-send when the brief holds "fewer than two concrete facts about
 * this **specific business**", because "generic personalisation is worse than
 * no personalisation — it reads as a mail merge and burns the prospect."
 *
 * The trap is that a lead provider's export gives you job title, company name,
 * industry and headcount for *every row*. A gate that counts those passes
 * everything and gates nothing, while producing exactly the mail-merge output
 * §6 is trying to prevent: "As Head of Ops at Northwind Logistics, a 30-person
 * freight company…" is a sentence you can send to five hundred people with a
 * find-and-replace.
 *
 * So facts are split. `generic` facts are the ones every row has — they make
 * the email *addressed*, not *personal*. `specific` facts are the ones a mail
 * merge cannot produce: a technology this company actually uses, a sentence
 * describing what it actually does, the year it was actually founded, what this
 * person actually says about themselves, or something the operator went and
 * found out. High confidence needs at least one.
 */

export type Confidence = "high" | "low";

export type FactSpecificity = "generic" | "specific";

export interface BriefFact {
  key: string;
  /** Shown to the model and in the review UI. */
  label: string;
  value: string;
  specificity: FactSpecificity;
}

/** Narrow input, so the brief can be built and tested without database rows. */
export interface BriefInput {
  firstName: string | null;
  lastName: string | null;
  title: string | null;
  headline: string | null;
  city: string | null;
  country: string | null;
  notes: string | null;
  company: {
    name: string | null;
    industry: string | null;
    sizeBucket: string | null;
    description: string | null;
    keywords: string[] | null;
    foundedYear: number | null;
    hiringSignal: string | null;
    fundingStage: string | null;
  } | null;
}

export interface ResearchBrief {
  facts: BriefFact[];
  /** The subset that made the gate open. Empty means it did not. */
  specificFacts: BriefFact[];
  /** §6's primaries: without both, there is nothing to personalise *around*. */
  hasTitle: boolean;
  hasCompany: boolean;
  /** Computed here, in code. See {@link resolveConfidence}. */
  tier: Confidence;
  /**
   * What the operator would have to supply to move this lead to `high`,
   * phrased as instructions rather than field names — this is what the review
   * queue shows next to the notes box.
   */
  missingContext: string[];
}

function fact(
  key: string,
  label: string,
  value: string | null | undefined,
  specificity: FactSpecificity,
): BriefFact | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return { key, label, value: trimmed, specificity };
}

export function assembleBrief(input: BriefInput): ResearchBrief {
  const company = input.company;
  const keywords =
    company?.keywords?.filter((keyword) => keyword.trim().length > 0) ?? [];

  const candidates: (BriefFact | null)[] = [
    // --- Generic: present on essentially every exported row ----------------
    fact("title", "Job title", input.title, "generic"),
    fact("company", "Company", company?.name, "generic"),
    fact("industry", "Industry", company?.industry, "generic"),
    fact("size", "Company size", company?.sizeBucket, "generic"),
    fact(
      "location",
      "Location",
      [input.city, input.country].filter(Boolean).join(", "),
      "generic",
    ),

    // --- Specific: what a mail merge cannot produce -------------------------
    // Hiring leads the specific facts because it is the one that makes the
    // email timely: it is the difference between "I build AI systems" and "you
    // said last week you need someone who builds AI systems".
    fact("hiring", "What they are hiring for", company?.hiringSignal, "specific"),
    fact("funding", "Stage / funding", company?.fundingStage, "specific"),
    fact("headline", "Their own headline", input.headline, "specific"),
    fact("description", "What the company does", company?.description, "specific"),
    fact(
      "keywords",
      "Keywords / technologies",
      keywords.length > 0 ? keywords.join(", ") : null,
      "specific",
    ),
    fact(
      "foundedYear",
      "Founded",
      company?.foundedYear ? String(company.foundedYear) : null,
      "specific",
    ),
    // The operator's own research. §6's human-in-the-loop boundary: they read
    // the profile themselves and paste what matters.
    fact("notes", "Operator notes", input.notes, "specific"),
  ];

  const facts = candidates.filter(
    (candidate): candidate is BriefFact => candidate !== null,
  );
  const specificFacts = facts.filter((f) => f.specificity === "specific");

  const hasTitle = facts.some((f) => f.key === "title");
  const hasCompany = facts.some((f) => f.key === "company");

  const tier: Confidence =
    hasTitle && hasCompany && specificFacts.length > 0 ? "high" : "low";

  return {
    facts,
    specificFacts,
    hasTitle,
    hasCompany,
    tier,
    missingContext: describeGaps({ hasTitle, hasCompany, specificFacts }),
  };
}

function describeGaps(input: {
  hasTitle: boolean;
  hasCompany: boolean;
  specificFacts: BriefFact[];
}): string[] {
  const gaps: string[] = [];

  if (!input.hasTitle) {
    gaps.push("No job title — the email has no role to speak to.");
  }
  if (!input.hasCompany) {
    gaps.push("No company name — there is nothing to address the email around.");
  }
  if (input.specificFacts.length === 0) {
    gaps.push(
      "Nothing specific to this business. Job title, company, industry and size are on every row of an export — an email built only on those reads as a mail merge. The strongest thing to add is what they are hiring for; after that, what they actually build, their stage, or something the founder said themselves. Put it in the hiring field or in notes — one concrete thing is enough.",
    );
  }

  return gaps;
}

/**
 * Renders the brief for the prompt, marking which facts are which.
 *
 * The model is told the specificity because §6's hard rules forbid inventing
 * facts, and a model that cannot tell "Industry: Logistics" (true of thousands
 * of companies) from "Keywords: shopify, klaviyo" (true of this one) will
 * happily build its personalisation on the first and call it research.
 */
export function renderBrief(brief: ResearchBrief): string {
  if (brief.facts.length === 0) return "(no information available)";

  const lines = brief.facts.map(
    (f) =>
      `- ${f.label}: ${f.value}${f.specificity === "generic" ? "  [generic — true of many companies; do not build the personalisation on this alone]" : ""}`,
  );

  return lines.join("\n");
}

/**
 * The final confidence, combining the computed gate with the model's own
 * self-report.
 *
 * **The model can only ever downgrade.** `resolveConfidence("low", "high")` is
 * `"low"` — a model that decides it did a good job on a brief holding nothing
 * specific does not get to open the gate. A gate the generated text can talk
 * its way past is not a gate, and a model instructed to "return high when you
 * have two facts" will count "is a company" as one.
 *
 * The reverse direction is honoured, because it is information the gate does
 * not have: the model has read the actual text and may see that the one
 * specific fact present is unusable ("Keywords: n/a, none, unknown").
 */
export function resolveConfidence(
  gate: Confidence,
  modelReported: Confidence,
): Confidence {
  return gate === "high" && modelReported === "high" ? "high" : "low";
}
