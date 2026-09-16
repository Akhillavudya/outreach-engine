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
    discover: vi.fn(async () => []),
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

describe("hunterSource discovery", () => {
  function discoverClient(
    companies: readonly {
      domain: string;
      personal?: number;
      generic?: number;
      total?: number;
    }[],
    results: HunterDomainSearch[] = [],
  ): HunterClient {
    const queue = [...results];
    return {
      domainSearch: vi.fn(async () => queue.shift() ?? domainResult()),
      verify: vi.fn(async () => ({ status: "valid" })),
      account: vi.fn(async () => ({})),
      discover: vi.fn(async () =>
        companies.map((c) => ({
          domain: c.domain,
          organization: c.domain,
          emails_count: {
            personal: c.personal ?? 0,
            generic: c.generic ?? 0,
            total: c.total ?? (c.personal ?? 0) + (c.generic ?? 0),
          },
        })),
      ),
    };
  }

  it("requires exactly one of domains and discover", () => {
    const schema = createHunterSource().paramsSchema;
    expect(() => schema.parse({ limit: 10 })).toThrow();
    expect(() =>
      schema.parse({ limit: 10, domains: ["a.com"], discover: { query: "x" } }),
    ).toThrow();
    expect(() => schema.parse({ limit: 10, discover: { query: "x" } })).not.toThrow();
  });

  it("never spends a credit on a company Hunter holds nobody for", async () => {
    // The entire reason discovery exists: `domain-search` costs a credit for
    // every domain that has anyone, and `discover` is free, so the empty ones
    // must be dropped before the paid call.
    const client = discoverClient([
      { domain: "has-people.dev", personal: 4 },
      { domain: "nobody.dev", personal: 0, generic: 0 },
      { domain: "generic-only.dev", personal: 0, generic: 6 },
    ]);

    await collect(createHunterSource({ client }), {
      discover: { query: "b2b" },
      limit: 50,
    });

    expect(client.domainSearch).toHaveBeenCalledTimes(1);
    expect(client.domainSearch).toHaveBeenCalledWith(
      expect.objectContaining({ domain: "has-people.dev" }),
      undefined,
    );
  });

  it("keeps a generic-only company when generic addresses are wanted", async () => {
    const client = discoverClient([{ domain: "generic-only.dev", generic: 6 }]);

    await collect(createHunterSource({ client }), {
      discover: { query: "b2b" },
      includeGeneric: true,
      limit: 50,
    });

    expect(client.domainSearch).toHaveBeenCalledTimes(1);
  });

  it("keeps Hunter's own order rather than ranking by contact count", async () => {
    const client = discoverClient([
      { domain: "few.dev", personal: 1 },
      { domain: "many.dev", personal: 9 },
      { domain: "some.dev", personal: 4 },
    ]);

    await collect(createHunterSource({ client }), {
      discover: { query: "b2b" },
      limit: 50,
    });

    const order = vi
      .mocked(client.domainSearch)
      .mock.calls.map(([request]) => request.domain);

    // Ranking by `emails_count` favours universities and NGOs over the small
    // companies actually being looked for — see `selectDiscoverable`.
    expect(order).toEqual(["few.dev", "many.dev", "some.dev"]);
  });

  it("passes the operator's filters through to discover", async () => {
    const client = discoverClient([{ domain: "a.dev", personal: 1 }]);

    await collect(createHunterSource({ client }), {
      discover: {
        headcount: ["1-10", "11-50"],
        countries: ["IN"],
        hiring: true,
      },
      limit: 5,
    });

    expect(client.discover).toHaveBeenCalledWith(
      expect.objectContaining({
        headcount: ["1-10", "11-50"],
        countries: ["IN"],
        hiring: true,
      }),
      undefined,
    );
  });

  it("refuses a query combined with filters, because Hunter drops the filters", () => {
    /*
     * Measured against the live API on 2026-09-17: sending `query` alongside
     * `country: IN` and headcount `1-10,11-50` came back as
     * `filters: { headcount: [1-10 … 501-1000] }` — no country — and 12.2M
     * results rather than 347k. Accepting the combination would mean paying
     * real credits to search companies the operator never asked for.
     */
    const schema = createHunterSource().paramsSchema;

    expect(() =>
      schema.parse({ limit: 5, discover: { query: "b2b", countries: ["IN"] } }),
    ).toThrow(/ignores every filter/);

    expect(() => schema.parse({ limit: 5, discover: { query: "b2b" } })).not.toThrow();
    expect(() =>
      schema.parse({ limit: 5, discover: { countries: ["IN"] } }),
    ).not.toThrow();
  });

  it("asks for the maximum addresses per domain, whatever the run limit is", async () => {
    // Hunter charges per query that returns anything, not per address, and
    // `minConfidence` filters after the call — so a small ask can pay full
    // price and then discard everything it bought.
    const client = stubClient([domainResult()]);

    await collect(createHunterSource({ client }), {
      domains: ["meridian.dev"],
      limit: 1,
    });

    expect(client.domainSearch).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 100 }),
      undefined,
    );
  });
});
