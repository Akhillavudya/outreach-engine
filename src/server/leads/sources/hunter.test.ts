import { describe, expect, it, vi } from "vitest";

import type { HunterClient, HunterDomainSearch } from "@/server/clients/hunter";

import { createHunterSource, hunterToRawLead, toDomain } from "./hunter";
import type { RawLead } from "./types";

function domainResult(overrides: Partial<HunterDomainSearch> = {}): HunterDomainSearch {
  return {
    domain: "meridian.dev",
    organization: "Meridian",
    description: "Recurring payments for small Indian businesses.",
    industry: "Financial Services",
    country: "IN",
    city: "Bengaluru",
    headcount: "11-50",
    technologies: ["stripe", "nextjs"],
    accept_all: false,
    emails: [
      {
        value: "asha@meridian.dev",
        type: "personal",
        confidence: 94,
        first_name: "Asha",
        last_name: "Rao",
        position: "Co-Founder",
        seniority: "executive",
        department: "executive",
        linkedin: "https://www.linkedin.com/in/asharao",
        sources: [{ uri: "https://meridian.dev/about", domain: "meridian.dev" }],
      },
    ],
    ...overrides,
  };
}

function stubClient(results: HunterDomainSearch[]): HunterClient {
  const queue = [...results];
  return {
    domainSearch: vi.fn(async () => queue.shift() ?? domainResult({ emails: [] })),
    verify: vi.fn(async () => ({ status: "valid" })),
    account: vi.fn(async () => ({})),
  };
}

async function collect(source: ReturnType<typeof createHunterSource>, params: unknown) {
  const parsed = source.paramsSchema.parse(params);
  const out: RawLead[] = [];
  for await (const lead of source.search(parsed, { workspaceId: "w1" })) out.push(lead);
  return out;
}

describe("toDomain", () => {
  it("reduces whatever was pasted to a bare hostname", () => {
    expect(toDomain("acme.com")).toBe("acme.com");
    expect(toDomain("https://www.acme.com/about?ref=1")).toBe("acme.com");
    expect(toDomain("  HTTP://Acme.com  ")).toBe("acme.com");
  });

  it("rejects what Hunter would reject, so one bad entry costs no credits", () => {
    expect(toDomain("not a domain")).toBeNull();
    expect(toDomain("asha@acme.com")).toBeNull();
    expect(toDomain("")).toBeNull();
  });
});

describe("hunterToRawLead", () => {
  it("records the public page the address was found on", () => {
    const result = domainResult();
    const lead = hunterToRawLead(result.emails![0]!, result);

    // §3.2's "where did this contact come from", answered with a link.
    expect(lead.sourceDetail).toBe(
      "hunter:meridian.dev — found on https://meridian.dev/about",
    );
  });

  it("falls back to the confidence score when Hunter gives no source URL", () => {
    const result = domainResult();
    const lead = hunterToRawLead({ ...result.emails![0]!, sources: [] }, result);

    expect(lead.sourceDetail).toBe("hunter:meridian.dev (confidence 94)");
  });

  it("carries the company facts the brief personalises on", () => {
    const result = domainResult();
    const lead = hunterToRawLead(result.emails![0]!, result);

    expect(lead.email).toBe("asha@meridian.dev");
    expect(lead.title).toBe("Co-Founder");
    expect(lead.company?.name).toBe("Meridian");
    expect(lead.company?.description).toBe(
      "Recurring payments for small Indian businesses.",
    );
    expect(lead.company?.keywords).toEqual(["stripe", "nextjs"]);
  });
});

describe("hunterSource", () => {
  it("claims public_listing, which is the basis its sources support", () => {
    expect(createHunterSource().consentBasis).toBe("public_listing");
  });

  it("reports a missing key as a value, not a throw", () => {
    const original = process.env.HUNTER_API_KEY;
    delete process.env.HUNTER_API_KEY;
    try {
      const availability = createHunterSource().availability();
      expect(availability.configured).toBe(false);
      expect(availability.reason).toMatch(/HUNTER_API_KEY/);
    } finally {
      if (original !== undefined) process.env.HUNTER_API_KEY = original;
    }
  });

  it("asks for personal addresses only, unless told otherwise", async () => {
    const client = stubClient([domainResult()]);
    await collect(createHunterSource({ client }), {
      domains: ["meridian.dev"],
      limit: 10,
    });

    expect(client.domainSearch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "personal" }),
      undefined,
    );

    const withGeneric = stubClient([domainResult()]);
    await collect(createHunterSource({ client: withGeneric }), {
      domains: ["meridian.dev"],
      includeGeneric: true,
      limit: 10,
    });

    expect(withGeneric.domainSearch).toHaveBeenCalledWith(
      expect.not.objectContaining({ type: expect.anything() }),
      undefined,
    );
  });

  it("skips a domain it cannot parse without failing the run", async () => {
    const client = stubClient([domainResult()]);

    const leads = await collect(createHunterSource({ client }), {
      domains: ["not a domain", "meridian.dev"],
      limit: 10,
    });

    expect(client.domainSearch).toHaveBeenCalledTimes(1);
    expect(leads).toHaveLength(1);
  });

  it("drops addresses below the confidence floor", async () => {
    const result = domainResult();
    const client = stubClient([
      {
        ...result,
        emails: [
          { ...result.emails![0]!, value: "low@meridian.dev", confidence: 40 },
          { ...result.emails![0]!, value: "high@meridian.dev", confidence: 90 },
        ],
      },
    ]);

    const leads = await collect(createHunterSource({ client }), {
      domains: ["meridian.dev"],
      minConfidence: 80,
      limit: 10,
    });

    expect(leads.map((lead) => lead.email)).toEqual(["high@meridian.dev"]);
  });

  it("treats the limit as a total across every domain", async () => {
    const result = domainResult();
    const twoEmails = {
      ...result,
      emails: [
        { ...result.emails![0]!, value: "one@meridian.dev" },
        { ...result.emails![0]!, value: "two@meridian.dev" },
      ],
    };
    const client = stubClient([twoEmails, twoEmails]);

    const leads = await collect(createHunterSource({ client }), {
      domains: ["meridian.dev", "other.dev"],
      limit: 2,
    });

    expect(leads).toHaveLength(2);
    // The second domain was never searched, so its credit was never spent.
    expect(client.domainSearch).toHaveBeenCalledTimes(1);
  });
});
