import { describe, expect, it } from "vitest";

import {
  assertPositioning,
  availability,
  identity,
  neverClaim,
  proof,
  renderNeverClaim,
  positioningWarnings,
  renderProof,
  resolveRegion,
  signOffLink,
} from "./positioning";

describe("resolveRegion", () => {
  it("recognises India by name and by code", () => {
    expect(resolveRegion("India")).toBe("india");
    expect(resolveRegion("  india  ")).toBe("india");
    expect(resolveRegion("IN")).toBe("india");
    expect(resolveRegion("ind")).toBe("india");
  });

  it("resolves everything else to global", () => {
    expect(resolveRegion("United States")).toBe("global");
    expect(resolveRegion("Germany")).toBe("global");
    expect(resolveRegion("Indonesia")).toBe("global");
  });

  it("resolves an unknown country to global, never to india", () => {
    // The failure directions are not symmetric: an India lead wrongly marked
    // global is offered slightly less, while a global lead wrongly marked india
    // is promised someone will walk into their office. Only one of those is a
    // promise that cannot be kept.
    expect(resolveRegion(null)).toBe("global");
    expect(resolveRegion(undefined)).toBe("global");
    expect(resolveRegion("")).toBe("global");
    expect(resolveRegion("   ")).toBe("global");
  });

  it("does not match Indonesia on a prefix", () => {
    // "Indonesia".startsWith("ind") is true, which is exactly the bug a
    // prefix match would introduce.
    expect(resolveRegion("Indonesia")).toBe("global");
  });
});

describe("availability", () => {
  it("offers on-site work only in India", () => {
    expect(availability.india.claim).toMatch(/on-site/i);
    expect(availability.global.claim).not.toMatch(/on-site|office/i);
  });

  it("answers the timezone objection in the global claim", () => {
    expect(availability.global.claim).toMatch(/hours|timezone/i);
  });
});

describe("proof inventory", () => {
  it("gives every asset something checkable", () => {
    for (const asset of proof) {
      expect(asset.evidence.trim().length, asset.key).toBeGreaterThan(0);
      expect(asset.relevantTo.length, asset.key).toBeGreaterThan(0);
    }
  });

  it("keeps every embargoed and private asset unlinkable", () => {
    // The three that must never carry a URL: the research is under embargo, and
    // the two operated systems are private repositories. A link here would be
    // a 404 in a stranger's browser.
    const unlinkable = ["materia", "outreach", "leadgen"];
    for (const key of unlinkable) {
      const asset = proof.find((a) => a.key === key);
      expect(asset, key).toBeDefined();
      expect(asset?.url, key).toBeNull();
    }
  });

  it("uses https for every link it does carry", () => {
    for (const asset of proof) {
      if (asset.url !== null) {
        expect(asset.url, asset.key).toMatch(/^https:\/\/\S+$/);
      }
    }
  });

  it("never mentions the voice agent anywhere in the inventory", () => {
    // Its own README says `dev` is a stub. It is the single flatly false claim
    // available to this prompt, so it must not appear even as a summary line.
    const haystack = JSON.stringify(proof).toLowerCase();
    expect(haystack).not.toContain("receptionist");
    expect(haystack).not.toContain("nova");
    expect(haystack).not.toContain("voice agent");
  });
});

describe("neverClaim", () => {
  it("forbids the voice agent, the embargoed work, and invented numbers", () => {
    const joined = neverClaim.join(" ").toLowerCase();
    expect(joined).toContain("voice agent");
    expect(joined).toContain("embargo");
    expect(joined).toContain("invent a number");
  });

  it("forbids naming a client", () => {
    expect(neverClaim.join(" ").toLowerCase()).toContain("never name a client");
  });
});

describe("renderProof", () => {
  const rendered = renderProof();

  it("prints every asset", () => {
    for (const asset of proof) {
      expect(rendered).toContain(asset.name);
      expect(rendered).toContain(asset.evidence);
    }
  });

  it("tells the model not to imply a link exists for unlinkable work", () => {
    expect(rendered).toContain("never imply one exists");
  });

  it("leaks no URL for an asset that has none", () => {
    // The rendered block is what the model sees. If an unlinkable asset's
    // section carried a URL from a neighbouring entry, the model could cite it
    // against the wrong project.
    const sections = rendered.split("### ").filter(Boolean);
    for (const asset of proof) {
      const section = sections.find((s) => s.startsWith(asset.name));
      expect(section, asset.key).toBeDefined();
      if (asset.url === null) {
        expect(section, asset.key).not.toMatch(/https:\/\//);
      }
    }
  });
});

describe("renderNeverClaim", () => {
  it("renders every rule as its own bullet", () => {
    const lines = renderNeverClaim().split("\n");
    expect(lines).toHaveLength(neverClaim.length);
    for (const line of lines) {
      expect(line.startsWith("- ")).toBe(true);
    }
  });
});

describe("signOffLink", () => {
  it("prefers the portfolio and falls back to GitHub", () => {
    // Whichever is configured, the invariant is the same: exactly one real
    // destination. A sign-off with no link leaves a founder who is interested
    // with nowhere to go.
    expect(signOffLink()).toMatch(/^https:\/\/\S+$/);
    expect(signOffLink()).toBe(identity.portfolio.trim() || identity.github);
  });
});

describe("positioningWarnings", () => {
  it("keeps warning while the portfolio is undeployed", () => {
    // Deliberately a warning and not a failure: it is weaker, not dishonest.
    // When the portfolio goes live this warning disappears on its own.
    const warnings = positioningWarnings();
    if (!identity.portfolio.trim()) {
      expect(warnings.join(" ")).toMatch(/portfolio/i);
    } else {
      expect(warnings.join(" ")).not.toMatch(/portfolio/i);
    }
  });
});

describe("assertPositioning", () => {
  it("passes: nothing in the inventory is dead or unevidenced", () => {
    expect(() => assertPositioning()).not.toThrow();
  });
});
