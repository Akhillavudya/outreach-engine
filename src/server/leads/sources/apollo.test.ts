import { describe, expect, it, vi } from "vitest";

import type { ApolloClient, ApolloPerson } from "@/server/clients/apollo";

import { apolloToRawLead, createApolloSource } from "./apollo";
import type { RawLead } from "./types";

/**
 * The adapter's job is to turn Apollo's payload into `RawLead` without ever
 * letting a locked placeholder address through, and to spend no more credits
 * than it was told to. Both are tested against a stub client — `PLAN.md` §2's
 * testing rules allow no network in `npm run test`.
 */

function person(overrides: Partial<ApolloPerson> = {}): ApolloPerson {
  return {
    id: "p1",
    first_name: "Asha",
    last_name: "Rao",
    title: "Co-Founder",
    headline: "Building payments infrastructure for Indian SMBs",
    email: "asha@meridian.dev",
    linkedin_url: "https://www.linkedin.com/in/asharao",
    city: "Bengaluru",
    country: "India",
    organization: {
      name: "Meridian",
      primary_domain: "meridian.dev",
      website_url: "https://meridian.dev",
      industry: "financial services",
      estimated_num_employees: 24,
      short_description: "Recurring payments for small Indian businesses.",
      keywords: ["payments", "upi"],
      founded_year: 2023,
      city: "Bengaluru",
      state: "Karnataka",
      country: "India",
      latest_funding_stage: "Seed",
    },
    ...overrides,
  };
}

function stubClient(
  pages: ApolloPerson[][],
  match?: ApolloClient["match"],
): ApolloClient {
  return {
    search: vi.fn(async ({ page }) => ({
      people: pages[page - 1] ?? [],
      totalEntries: pages.flat().length,
      totalPages: pages.length,
    })),
    match: match ?? vi.fn(async () => null),
    ping: vi.fn(async () => ({ totalEntries: 0 })),
  };
}

async function collect(source: ReturnType<typeof createApolloSource>, params: unknown) {
  const parsed = source.paramsSchema.parse(params);
  const out: RawLead[] = [];
  for await (const lead of source.search(parsed, { workspaceId: "w1" })) out.push(lead);
  return out;
}

describe("apolloToRawLead", () => {
  it("carries the facts §6 personalises on", () => {
    const lead = apolloToRawLead(person());

    expect(lead.firstName).toBe("Asha");
    expect(lead.headline).toBe("Building payments infrastructure for Indian SMBs");
    expect(lead.company?.description).toBe(
      "Recurring payments for small Indian businesses.",
    );
    expect(lead.company?.keywords).toEqual(["payments", "upi"]);
    expect(lead.company?.foundedYear).toBe("2023");
    expect(lead.company?.fundingStage).toBe("Seed");
  });

  it("buckets a headcount into the band the schema stores", () => {
    expect(apolloToRawLead(person()).company?.sizeBucket).toBe("11-50");
    expect(
      apolloToRawLead(
        person({ organization: { estimated_num_employees: 4, name: "Tiny" } }),
      ).company?.sizeBucket,
    ).toBe("1-10");
    expect(
      apolloToRawLead(person({ organization: { name: "Unknown size" } })).company
        ?.sizeBucket,
    ).toBeNull();
  });

  it("records Apollo's person id as the provenance §3.2 requires", () => {
    expect(apolloToRawLead(person()).sourceDetail).toBe("apollo:p1");
  });

  it("drops the locked-email placeholder rather than importing it", () => {
    // This is the one that would hard-bounce: it is syntactically valid, and
    // `domain.com` really does accept mail, so nothing downstream would catch
    // it. See the adapter's comment.
    const lead = apolloToRawLead(person({ email: "email_not_unlocked@domain.com" }));
    expect(lead.email).toBeNull();
    expect(lead.firstName).toBe("Asha");
  });
});

describe("apolloSource.availability", () => {
  it("reports a missing key as a value, not a throw", () => {
    const original = process.env.APOLLO_API_KEY;
    delete process.env.APOLLO_API_KEY;
    try {
      const availability = createApolloSource().availability();
      expect(availability.configured).toBe(false);
      expect(availability.reason).toMatch(/APOLLO_API_KEY/);
    } finally {
      if (original !== undefined) process.env.APOLLO_API_KEY = original;
    }
  });
});

describe("apolloSource.search", () => {
  it("stops at the limit rather than draining the result set", async () => {
    const client = stubClient([[person({ id: "a" }), person({ id: "b" })]]);
    const source = createApolloSource({ client });

    const leads = await collect(source, { limit: 1 });

    expect(leads).toHaveLength(1);
    expect(leads[0]?.sourceDetail).toBe("apollo:a");
  });

  it("pages until the limit is met", async () => {
    const client = stubClient([
      [person({ id: "a" }), person({ id: "b" })],
      [person({ id: "c" })],
    ]);
    const source = createApolloSource({ client });

    const leads = await collect(source, { limit: 3 });

    expect(leads.map((lead) => lead.sourceDetail)).toEqual([
      "apollo:a",
      "apollo:b",
      "apollo:c",
    ]);
  });

  it("stops on an empty page even when pagination claims more", async () => {
    const client: ApolloClient = {
      search: vi.fn(async () => ({ people: [], totalEntries: 999, totalPages: 99 })),
      match: vi.fn(async () => null),
      ping: vi.fn(async () => ({ totalEntries: 0 })),
    };

    const leads = await collect(createApolloSource({ client }), { limit: 50 });

    expect(leads).toEqual([]);
    expect(client.search).toHaveBeenCalledTimes(1);
  });

  it("does not spend an export credit unless revealEmails is on", async () => {
    const match = vi.fn(async () => null);
    const client = stubClient(
      [[person({ email: "email_not_unlocked@domain.com" })]],
      match,
    );

    const leads = await collect(createApolloSource({ client }), { limit: 5 });

    expect(match).not.toHaveBeenCalled();
    expect(leads[0]?.email).toBeNull();
  });

  it("reveals a locked email when asked, and keeps the row when Apollo has none", async () => {
    const match = vi
      .fn<ApolloClient["match"]>()
      .mockResolvedValueOnce(person({ id: "a", email: "asha@meridian.dev" }))
      .mockResolvedValueOnce(null);

    const client = stubClient(
      [
        [
          person({ id: "a", email: "email_not_unlocked@domain.com" }),
          person({ id: "b", email: "email_not_unlocked@domain.com" }),
        ],
      ],
      match,
    );

    const leads = await collect(createApolloSource({ client }), {
      limit: 5,
      revealEmails: true,
    });

    expect(match).toHaveBeenCalledTimes(2);
    expect(leads[0]?.email).toBe("asha@meridian.dev");
    // A name and a LinkedIn URL is worse than an email and better than nothing.
    expect(leads[1]?.email).toBeNull();
    expect(leads[1]?.linkedinUrl).toBe("https://www.linkedin.com/in/asharao");
  });

  it("skips rows with no usable address when requireEmail is set", async () => {
    const client = stubClient([
      [
        person({ id: "a", email: "email_not_unlocked@domain.com" }),
        person({ id: "b", email: "asha@meridian.dev" }),
      ],
    ]);

    const leads = await collect(createApolloSource({ client }), {
      limit: 5,
      requireEmail: true,
    });

    expect(leads).toHaveLength(1);
    expect(leads[0]?.sourceDetail).toBe("apollo:b");
  });

  it("stops issuing calls once the caller aborts", async () => {
    const controller = new AbortController();
    const client = stubClient([[person({ id: "a" })], [person({ id: "b" })]]);
    const source = createApolloSource({ client });
    const parsed = source.paramsSchema.parse({ limit: 10 });

    const leads: RawLead[] = [];
    for await (const lead of source.search(parsed, {
      workspaceId: "w1",
      signal: controller.signal,
    })) {
      leads.push(lead);
      controller.abort();
    }

    expect(leads).toHaveLength(1);
    expect(client.search).toHaveBeenCalledTimes(1);
  });
});
