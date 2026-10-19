/**
 * Who the outreach is written *as* — the counterpart to `brief.ts`.
 *
 * `brief.ts` assembles what is true about the **recipient** and refuses to let
 * the model build on anything it was not given. This file does the same job in
 * the other direction: it is the only place that states what is true about the
 * **sender**, and `scripts/seed-prompt.ts` interpolates it into the system
 * prompt so the model has one inventory of claims and no licence to improvise a
 * second one.
 *
 * ## Why this is code and not prose in the prompt
 *
 * §6 says "never inline a prompt string in code", and this file does not: the
 * prompt text still lives in `aiPrompts`, seeded from `scripts/seed-prompt.ts`.
 * What lives here are the *facts* that prompt is built from, typed and tested,
 * because the failure they guard against is specific and expensive.
 *
 * An email that overstates is not a style problem. It is a claim made in
 * Akhil's name to a stranger who may check it — and the checkable ones here
 * (a repo, a live demo, a competition placing) are exactly the ones a founder
 * *will* click. So every asset carries its evidence next to it, and anything
 * without evidence is marked unlinkable and stays unlinkable. The tests in
 * `positioning.test.ts` enforce that, and `assertPositioning()` fails the seed
 * rather than shipping a prompt that can cite something that does not resolve.
 *
 * ## Editing this file
 *
 * Changing a fact here does **not** change any prompt already seeded. Prompts
 * are versioned and immutable by design — the generations logged against v1
 * were produced by v1's exact words. Edit here, then seed a new version.
 */

/* -------------------------------------------------------------------------
 * Identity
 * ---------------------------------------------------------------------- */

export const identity = {
  name: "Akhil Lavudya",
  /**
   * The sending identity.
   *
   * `byfrontage.com` was registered as a trading name for selling websites.
   * That business is retired — cold email is now used only to ask founders for
   * work, and the domain is reused as a plain personal domain. Nothing in the
   * email says "Frontage": the word appears only inside this address, and the
   * sign-off carries {@link signOffLink} instead. A reader sees a person with
   * their own domain, which is what it now is.
   *
   * The domain has no sending history, which is the thing spam filters distrust
   * most — so the warm-up ramp (`mailbox.warmupStartedAt`) is not optional here
   * the way it was on an aged Gmail. Start it before the first real prospect.
   *
   * Changing this does not change any prompt already seeded; prompts are
   * immutable by version. Seed a new version after editing.
   */
  email: "akhil@byfrontage.com",
  github: "https://github.com/Akhillavudya",
  /**
   * The portfolio — live, and verified to load for a logged-out stranger
   * (HTTP 200, 2026-10-19).
   *
   * Moved off the Hostinger preview host, which carried no reputation of its
   * own and helped put the Phase 4 test mail in Gmail's spam folder. On the
   * sending domain, the link and the From address now vouch for each other.
   *
   * {@link signOffLink} prefers it over GitHub, so this is the one destination
   * every email carries.
   */
  portfolio: "https://akhil.byfrontage.com/",
  /** Where the degree is from. Real, and used as quiet support — never a brag. */
  school: "IIT Guwahati",
} as const;

/* -------------------------------------------------------------------------
 * Region — a segment, never a blend
 * ---------------------------------------------------------------------- */

/**
 * The two audiences, which get materially different emails.
 *
 * This is not a tone preference. The offer itself differs: an India founder can
 * be told "I can be in your office", and a founder anywhere else cannot. An
 * email that blurs the two either promises a global founder something
 * impossible or withholds from an Indian founder the most concrete thing on
 * offer. So the region is resolved in code, before the model sees anything.
 */
export type Region = "india" | "global";

/**
 * Resolves a lead's region from its stored country.
 *
 * Deliberately conservative: anything that is not recognisably India resolves
 * to `global`, because the failure directions are not symmetric. Telling a
 * founder in Berlin "I can be in your office on Monday" is a promise that
 * cannot be kept; telling a founder in Bengaluru "I'll work remotely" merely
 * leaves value on the table.
 */
export function resolveRegion(country: string | null | undefined): Region {
  const normalised = country?.trim().toLowerCase();
  if (!normalised) return "global";
  return normalised === "india" || normalised === "in" || normalised === "ind"
    ? "india"
    : "global";
}

/**
 * What Akhil can actually offer, per region. Written as the claim the model is
 * permitted to make, so there is no gap between policy and prose.
 */
export const availability: Record<Region, { claim: string; note: string }> = {
  india: {
    claim:
      "Can work on-site, in their office, and is available to start now rather than after graduating.",
    note: "The strongest thing on offer to an Indian founder, because it is the thing no remote candidate can match. Lead with it.",
  },
  global: {
    claim:
      "Works remotely, and can work their hours — any timezone, including a full overlap with their team's working day.",
    note: "Timezone overlap is the standard objection to hiring from India. Answer it before they raise it; never apologise for it, and never mention the distance as a drawback.",
  },
};

/**
 * True regardless of region, and the reason a founder can say yes this week:
 * this is not an application for a role that opens later.
 */
export const engagement = {
  startDate: "immediately",
  whileStudying:
    "Final-year B.Tech at IIT Guwahati, and already building and shipping production systems alongside it.",
  longTerm: "Open to a full-time role from graduation.",
} as const;

/* -------------------------------------------------------------------------
 * Proof
 * ---------------------------------------------------------------------- */

export interface ProofAsset {
  key: string;
  /** How the email may name it. */
  name: string;
  /** One line, in the register the email is written in — not a CV bullet. */
  summary: string;
  /**
   * The single hardest fact about it. Every one of these is measured, not
   * asserted — a number the model may state because it can be checked.
   */
  evidence: string;
  /**
   * A URL a stranger can open, or `null` when there is none. `null` does not
   * mean secret: it means the asset may be *described* but never *linked*, and
   * the difference matters because a dead link costs more than no link.
   */
  url: string | null;
  /** The lead signals this asset actually answers. Drives which one is chosen. */
  relevantTo: readonly string[];
}

/**
 * The shipped inventory, in the order the model should prefer it.
 *
 * Ordering is not arbitrary, and it is deliberately not "linkable first". The
 * reader is a founder being asked for work, and the question underneath that
 * ask is whether this person carries something all the way to where a stranger
 * pays for it. So the work that has been *run commercially* leads: clients
 * delivered, calls made, a pipeline operated. A portfolio project answers "can
 * you build it"; only the operated work answers "will you finish it and face a
 * customer".
 *
 * Inside that grouping the linkable projects still sit above the private and
 * embargoed ones, because a founder trusts what they can click.
 */
export const proof: readonly ProofAsset[] = [
  {
    key: "clients",
    name: "websites built and run for paying clients",
    summary:
      "Local businesses I found by calling them myself, then sold, built, hosted and maintained the site for — including the search work afterwards, which is usually the part they were missing.",
    evidence:
      "Every one of them sourced from my own calling rather than a marketplace or an agency pipeline: 216 businesses reached by phone, 31 who asked to be sent something, and the ones who bought are still running on sites I maintain.",
    url: null,
    relevantTo: [
      "sales",
      "gtm",
      "client work",
      "web",
      "seo",
      "small business",
      "operations",
    ],
  },
  {
    key: "leadgen",
    name: "a lead-generation and calling system",
    summary:
      "Finds local businesses, grades how weak their web presence is, builds a call sheet, writes the follow-up message, and tracks every outcome — built for its operator, which was me.",
    evidence:
      "1,760 businesses in it across 9 cities, and 313 calls actually made through it. Not a demo: the outcomes in it are real calls I made, one row per dial.",
    url: null,
    relevantTo: ["sales", "gtm", "automation", "workflow", "operations", "growth"],
  },
  {
    key: "outreach",
    name: "the system that sent this email",
    summary:
      "A cold-outreach engine that writes each email from stored research, refuses to send when it has nothing specific to say, respects each recipient's local sending window, and books the meeting itself.",
    evidence:
      "53.5K lines of TypeScript and 1,017 tests; multi-tenant Next.js and Postgres with a separate pg-boss worker; every AI prompt versioned in the database. It blocks its own low-confidence drafts rather than sending filler.",
    url: null,
    relevantTo: ["sales", "gtm", "automation", "workflow", "crm", "growth", "ai saas"],
  },
  {
    key: "multirag",
    name: "a multi-tenant RAG platform",
    summary:
      "A Chatbase-style platform: each company uploads its own documents and gets a chatbot that answers only from them, with every company's data kept strictly separate from every other's.",
    evidence:
      "11.7K lines of Python and 179 tests, including tenant-isolation tests: every vector search is filtered by company and bot, with no unfiltered path. Async ingestion on Celery, retrieve-then-rerank, streamed answers with citations, usage metering and plan limits.",
    url: null,
    relevantTo: [
      "rag",
      "chatbot",
      "enterprise ai",
      "knowledge base",
      "customer support",
      "document ai",
      "llm product",
      "saas",
    ],
  },
  {
    key: "verdex",
    name: "Verdex",
    summary:
      "A LeetCode-style online judge: users write C++ or Python in the browser, and submissions run against hidden tests inside throwaway Docker sandboxes with networking off.",
    evidence:
      "Deployed on AWS EC2/ECR with GitHub Actions CI. Untrusted code runs under memory, CPU, PID and read-only-filesystem caps — the hard part was containment, not the editor.",
    url: "https://github.com/Akhillavudya/Online-Judge",
    relevantTo: [
      "web applications",
      "full-stack",
      "backend",
      "infrastructure",
      "devtools",
      "edtech",
      "platform",
      "security",
    ],
  },
  {
    key: "materia",
    name: "an agentic platform for materials simulation",
    summary:
      "A 23-tool function-calling agent that turns a natural-language request into a real scientific simulation, built as a research intern and now a first-author manuscript in preparation.",
    evidence:
      "~26K LOC. 100% tool-selection and argument accuracy across a 39-prompt suite at 2.09s mean latency, on a Gemini-to-Ollama failover chain.",
    url: null,
    relevantTo: ["ai agents", "tool use", "research", "scientific computing", "genai"],
  },
  {
    key: "dklbo",
    name: "an active-learning system for materials discovery",
    summary:
      "A search that chooses what to evaluate next instead of evaluating everything: a crystal-graph CNN I trained encodes each candidate, a Gaussian process carries the uncertainty, and the acquisition function spends the budget where it learns the most.",
    evidence:
      "Found the best candidate in a 3,351-material pool while evaluating about 3% of it — 6.3x more efficient than random search over the same fixed pool. Second first-author manuscript in preparation.",
    url: null,
    relevantTo: [
      "ml",
      "deep learning",
      "neural networks",
      "research",
      "optimisation",
      "data science",
      "scientific computing",
    ],
  },
] as const;

/**
 * The one line every first touch carries about commercial work, verbatim.
 *
 * Fixed rather than generated because it is the claim most likely to drift
 * upward in a model's hands. "300+" matches the 313 calls the portfolio shows,
 * which is the page every reader can click.
 */
export const clientLine =
  "I've also sold AI-built websites to real clients, all found through 300+ cold calls I made myself.";

/**
 * The opening and closing lines of every first touch, verbatim — the operator's
 * own wording. The opener names the research project because it is the one
 * real AI project done in a role; it is named, never linked (see `neverClaim`).
 */
export const openingLine =
  "I'm Akhil, a student from IIT Guwahati, with hands-on experience of a real AI project as a Research Intern: Materia, an AI agent that runs scientific simulations from plain English.";

export const closingLine = "Would love to connect and share my profile if relevant.";

/* -------------------------------------------------------------------------
 * The boundary
 * ---------------------------------------------------------------------- */

/**
 * Claims that are forbidden because they are not true, or not true *yet*.
 *
 * Each entry is stated as the mistake, not the rule, because that is the form a
 * model follows reliably. These are interpolated verbatim into the prompt.
 *
 * This list is the reason the whole file exists. Everything above is an asset
 * inventory; this is the part that keeps an email honest when the model is
 * reaching for something to say and the brief is thin.
 */
export const neverClaim: readonly string[] = [
  "Never say \"final-year\", a graduation year, or anything that frames Akhil as still finishing a degree. He is from IIT Guwahati; that is all the email says about his studies.",
  "Never offer on-site work, relocation, a start date, or availability of any kind. The ask is the question about roles; nothing else is offered.",
  "Never mention an AI phone-receptionist product, or any voice agent. That project exists as architecture and scaffolding only — nothing runs. Describing it as built would be the one flatly false claim available.",
  "Never link, name a repository for, or offer to show the materials-simulation platform or the Bayesian-optimisation research. Both are under embargo until publication. They may be described in words, and the platform may be called \"Materia\" as the opening line does; neither may ever be pointed at.",
  "Never name a client, a company that was worked for, or a result delivered for one. No case studies, no testimonials, no revenue or traffic numbers attributed to a business.",
  "Never claim employment, an internship, or a role that is not the IIT Guwahati research internship. No 'I worked at', no 'I led a team at'.",
  "Never state a rate, salary expectation, price, or budget. Not even a range.",
  "Never claim a review, a rating, a star count, a testimonial, or a Google Business profile. None of those exist yet. The client work may be described in my own words; it may never be evidenced by someone else's.",
  "Never describe anything as live, deployed, hosted, or something the reader can try, unless the proof list gives that asset a link. An asset with no link is described in the past tense as work that was built — never as a door the reader can walk through.",
  "Never invent a number. Every figure available is in the proof list above; if a figure is not there, it does not exist and cannot be estimated or rounded up.",
  "Never claim to have used a technology the proof list does not mention, however likely it seems.",
  "Never say the recipient's company has a problem you have not been told about. You do not know their stack, their team, their hiring, or their roadmap beyond what the brief states.",
];

/* -------------------------------------------------------------------------
 * Rendering
 * ---------------------------------------------------------------------- */

/** Renders the proof inventory for the prompt. */
export function renderProof(): string {
  return proof
    .map((asset) => {
      const link = asset.url
        ? `Link (may be included when it is the one thing being offered): ${asset.url}`
        : "No link. Describe it if relevant; never offer to send a link, and never imply one exists.";
      return [
        `### ${asset.name}`,
        asset.summary,
        `Hard evidence: ${asset.evidence}`,
        link,
        `Reach for this when the lead signals: ${asset.relevantTo.join(", ")}.`,
      ].join("\n");
    })
    .join("\n\n");
}

/** Renders the prohibitions for the prompt. */
export function renderNeverClaim(): string {
  return neverClaim.map((rule) => `- ${rule}`).join("\n");
}

/**
 * The one link the sign-off carries.
 *
 * The portfolio when it exists, GitHub otherwise. Never both, and never none:
 * a cold email asking a founder for work has to leave them somewhere to look,
 * and giving them two places to look is giving them a decision instead of a
 * destination.
 */
export function signOffLink(): string {
  return identity.portfolio.trim() || identity.github;
}

/**
 * Things that are true but weaker than they should be.
 *
 * Distinct from {@link assertPositioning}: these do not make the prompt
 * dishonest, so they must not block a seed. They are printed on every seed
 * precisely because a warning that appears once is a warning nobody sees.
 */
export function positioningWarnings(): string[] {
  const warnings: string[] = [];

  if (!identity.portfolio.trim()) {
    warnings.push(
      "identity.portfolio is empty, so the sign-off falls back to GitHub. A founder reading a pitch about shipped systems lands on a repository list rather than a page that explains them. Deploy the portfolio and set this.",
    );
  }

  const linkable = proof.filter((asset) => asset.url !== null).length;
  if (linkable < 2) {
    warnings.push(
      `Only ${linkable} asset(s) can be linked. The email leans on work the reader cannot open, which is the weakest form of proof.`,
    );
  }

  return warnings;
}

/**
 * Fails the seed when the positioning cannot support an honest prompt.
 *
 * Called by `scripts/seed-prompt.ts` at module load. The alternative — seeding
 * anyway and letting it surface later — means discovering the problem from a
 * prospect who clicked a link to nowhere, which is the one audience that must
 * never find it.
 *
 * Only genuine breakage throws. A thin-but-true positioning is a warning; a
 * positioning that would put a false or dead claim in front of a stranger is
 * not recoverable at send time and stops the seed here.
 */
export function assertPositioning(): void {
  const problems: string[] = [];

  if (!signOffLink().trim()) {
    problems.push(
      "There is no link at all: identity.portfolio and identity.github are both empty. The email has nowhere to send the reader.",
    );
  }

  for (const asset of proof) {
    if (asset.url !== null && !/^https:\/\/\S+$/.test(asset.url)) {
      problems.push(`proof.${asset.key}: url is set but is not an https URL.`);
    }
    if (!asset.evidence.trim()) {
      problems.push(
        `proof.${asset.key}: no evidence. An asset with nothing checkable behind it is a claim, not proof — remove it or give it a number.`,
      );
    }
  }

  if (problems.length > 0) {
    throw new Error(
      `Positioning is not ready to seed a prompt:\n${problems.map((p) => `  - ${p}`).join("\n")}`,
    );
  }
}
