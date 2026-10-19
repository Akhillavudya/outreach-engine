import { describe, expect, it } from "vitest";

import {
  CLASSIFY_SYSTEM_PROMPT,
  OUTREACH_SYSTEM_PROMPT,
  OUTREACH_USER_TEMPLATE,
  OUTREACH_VARIABLES,
} from "../../scripts/seed-prompt";
import { proof, signOffLink } from "../../src/server/ai/positioning";

/**
 * What the seeded prompt is allowed to contain.
 *
 * These assertions exist because the prompt is a 12,000-character string that
 * nobody re-reads, and the expensive failures are all *silent*: a claim that
 * survived the pivot, a link the model can cite that resolves to nothing, a
 * variable declared but never referenced. None of those break a build, and each
 * one reaches a stranger's inbox under a real name before anyone notices.
 */

describe("outreach.first_touch — the proof inventory reaches the prompt", () => {
  it("includes every asset and its hard evidence", () => {
    for (const asset of proof) {
      expect(OUTREACH_SYSTEM_PROMPT, asset.key).toContain(asset.name);
      expect(OUTREACH_SYSTEM_PROMPT, asset.key).toContain(asset.evidence);
    }
  });

  it("carries no URL for work that cannot be linked", () => {
    // The embargoed research and the two private systems. A model that can see
    // a URL next to them will eventually offer it.
    for (const asset of proof) {
      if (asset.url === null) continue;
      expect(OUTREACH_SYSTEM_PROMPT).toContain(asset.url);
    }
    expect(OUTREACH_SYSTEM_PROMPT).not.toMatch(/materia[a-z-]*\.(com|io|dev)/i);
  });

  it("ends on exactly one link, and it is the sign-off", () => {
    const links = OUTREACH_SYSTEM_PROMPT.match(/https:\/\/\S+/g) ?? [];
    const signOff = links.filter((link) => link === signOffLink());
    expect(signOff.length).toBe(1);
  });
});

describe("outreach.first_touch — the pivot actually happened", () => {
  const dead = [
    "byfrontage",
    "Frontage",
    "US/Canada",
    "web developer",
    "lose customers",
    "independent developer",
  ];

  // The portfolio now lives on a byfrontage.com subdomain, so the sign-off link
  // legitimately contains the old trading name. The prose must not.
  const prose = OUTREACH_SYSTEM_PROMPT.replaceAll(signOffLink(), "");

  it.each(dead)("no longer mentions %s", (phrase) => {
    expect(prose).not.toContain(phrase);
  });

  it("forbids the one project that is not built", () => {
    expect(OUTREACH_SYSTEM_PROMPT).toContain("voice agent");
    // …and never describes it as though it were.
    expect(OUTREACH_SYSTEM_PROMPT).not.toMatch(/built an? (AI )?(phone|voice)/i);
  });

  it("refuses a call and a link in the first email", () => {
    expect(OUTREACH_SYSTEM_PROMPT).toMatch(/Do NOT ask for a call/);
    expect(OUTREACH_SYSTEM_PROMPT).toMatch(/Do NOT include a link anywhere in the prose/);
  });

  it("asks about roles in areas chosen from the company, not a fixed list", () => {
    // The operator's reference email: one direct question about internship or
    // full-time openings, scoped to two or three areas that fit the company.
    expect(OUTREACH_SYSTEM_PROMPT).toContain("internship or full-time opportunities");
    expect(OUTREACH_SYSTEM_PROMPT).toMatch(/## CHOOSING THE ROLE AREAS/);
    // …and never an area there is no proof for, however well it fits them.
    expect(OUTREACH_SYSTEM_PROMPT).toMatch(
      /Never name an area the inventory gives no proof for/,
    );
  });

  it("keeps the first touch short and free of benchmark numbers", () => {
    expect(OUTREACH_SYSTEM_PROMPT).toMatch(/under 90 words/i);
    expect(OUTREACH_SYSTEM_PROMPT).toMatch(/No benchmark scores/);
  });

  it("opens with a greeting and who Akhil is", () => {
    expect(OUTREACH_SYSTEM_PROMPT).toContain('"Hi <first name>,"');
    expect(OUTREACH_SYSTEM_PROMPT).toContain("I'm Akhil, a final-year student at");
  });
});

describe("outreach.first_touch — template and variables agree", () => {
  it("declares every variable the template uses", () => {
    const used = new Set(
      [...OUTREACH_USER_TEMPLATE.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)].map(
        (match) => match[1],
      ),
    );
    const declared = new Set(OUTREACH_VARIABLES.map((variable) => variable.name));

    for (const name of used) {
      expect(declared, `{{${name}}} is used but not declared`).toContain(name);
    }
  });

  it("uses every variable it declares", () => {
    // `renderTemplate` throws on an undeclared variable but says nothing about
    // a declared one that is never referenced — which is how a value silently
    // stops reaching the model.
    for (const variable of OUTREACH_VARIABLES) {
      expect(OUTREACH_USER_TEMPLATE, variable.name).toContain(`{{${variable.name}}}`);
    }
  });

  it("takes the region-resolved offer as a variable, not a judgement", () => {
    expect(OUTREACH_USER_TEMPLATE).toContain("{{availability}}");
    expect(OUTREACH_SYSTEM_PROMPT).toMatch(/USE THE SUPPLIED LINE, NOT YOUR OWN/);
  });
});

describe("reply.classify — the labels moved with the pivot", () => {
  it("treats no-headcount as an objection rather than a refusal", () => {
    // The commonest reply this system will receive, and the one most likely to
    // be thrown away by a classifier written for a sales funnel.
    expect(CLASSIFY_SYSTEM_PROMPT).toContain("no budget or headcount");
    const objection = CLASSIFY_SYSTEM_PROMPT.slice(
      CLASSIFY_SYSTEM_PROMPT.indexOf('- "objection"'),
      CLASSIFY_SYSTEM_PROMPT.indexOf('- "not_interested"'),
    );
    expect(objection).toContain("no budget or headcount");
    expect(objection).toContain("students or interns");
  });

  it("counts a request for a CV as positive", () => {
    expect(CLASSIFY_SYSTEM_PROMPT).toMatch(/CV, portfolio, or more detail is "positive"/);
  });

  it("still protects the recipient where two labels fit", () => {
    expect(CLASSIFY_SYSTEM_PROMPT).toContain(
      '"unsubscribe_request" over "not_interested"',
    );
  });
});
