import { z } from "zod";

import {
  APOLLO_MAX_PER_PAGE,
  createApolloClient,
  isLockedEmail,
  type ApolloClient,
  type ApolloPerson,
} from "@/server/clients/apollo";
import { serverEnv } from "@/env";

import type { LeadSource, RawLead, SourceAvailability, SourceContext } from "./types";

/**
 * Apollo as a {@link LeadSource} — `PLAN.md` §3.1.
 *
 * The registry used to say this adapter was deliberately absent because Apollo
 * has "no free tier worth building against". That was a judgement about money,
 * not about design, and it stops applying the moment the operator pays for a
 * key. Nothing downstream of {@link RawLead} changes to accommodate it, which
 * is the seam §3.1 asked for.
 *
 * Two things about this adapter are load-bearing:
 *
 *  1. **Locked emails are dropped, never imported.** A search result the plan
 *     has not unlocked carries the literal string
 *     `email_not_unlocked@domain.com`. It parses as an address, it survives
 *     normalisation, and a DNS verifier would call it `valid` because
 *     `domain.com` really does accept mail. It would then hard-bounce, which
 *     §3.3 treats as the fastest way to wreck a sending domain. So an unlocked
 *     row yields with `email: null` and the operator decides whether to spend
 *     the credit.
 *  2. **Revealing costs money per person.** `revealEmails` is off by default
 *     and the caller is told the count before it runs.
 *
 * Consent basis is `legitimate_interest`, the same as CSV: Apollo is a licensed
 * B2B database of business contacts in professional roles, and the operator is
 * the one asserting the approach is relevant. `public_listing` would be the
 * wrong claim — nothing here was published on a page anyone can open.
 */

export const apolloSearchParamsSchema = z.object({
  /** Job titles. Apollo matches these loosely: "Founder" also finds "Co-Founder". */
  titles: z.array(z.string().trim().min(1)).max(50).optional(),
  /** `owner`, `founder`, `c_suite`, `vp`, `head`, `director`, `manager`, … */
  seniorities: z.array(z.string().trim().min(1)).max(20).optional(),
  /** Where the person is: `"India"`, `"Bangalore, India"`, `"San Francisco"`. */
  personLocations: z.array(z.string().trim().min(1)).max(50).optional(),
  /** Where the company is headquartered. */
  organizationLocations: z.array(z.string().trim().min(1)).max(50).optional(),
  /** Restricts the search to named company domains. */
  domains: z.array(z.string().trim().min(1)).max(100).optional(),
  /** Headcount bands, each `"min,max"`. `["1,10", "11,50"]`. */
  employeeRanges: z
    .array(z.string().regex(/^\d+,\d+$/, 'each range is "min,max", e.g. "1,10"'))
    .max(10)
    .optional(),
  /** Free text, matched against the person and their company. */
  keywords: z.string().trim().max(500).optional(),
  /**
   * Spend an export credit per person to reveal a locked work email.
   *
   * Off by default. See the class comment: this is the only parameter here
   * that costs money per row rather than per page.
   */
  revealEmails: z.boolean().default(false),
  /**
   * Only yield people whose email is usable.
   *
   * Without it a search returns rows with no address, which are still worth
   * having — a name, a title and a LinkedIn URL is a `manual` follow-up — but
   * are not sendable. The import runner counts them either way.
   */
  requireEmail: z.boolean().default(false),
  limit: z.number().int().positive().max(1_000),
});

export type ApolloSearchParams = z.infer<typeof apolloSearchParamsSchema>;

/** `estimated_num_employees` is a number; the schema column wants a band. */
function sizeBucket(count: number | null | undefined): string | null {
  if (typeof count !== "number" || !Number.isFinite(count) || count <= 0) return null;
  if (count <= 10) return "1-10";
  if (count <= 50) return "11-50";
  if (count <= 200) return "51-200";
  if (count <= 500) return "201-500";
  if (count <= 1_000) return "501-1000";
  if (count <= 5_000) return "1001-5000";
  return "5000+";
}

/** `["Bangalore", null, "India"] → "Bangalore, India"`. */
function join(...parts: (string | null | undefined)[]): string | null {
  const kept = parts.map((p) => p?.trim()).filter((p): p is string => Boolean(p));
  return kept.length > 0 ? kept.join(", ") : null;
}

/**
 * Maps one Apollo record onto {@link RawLead}.
 *
 * Exported for the test suite and for the `--dry-run` path, which prints what
 * would be imported without writing anything.
 */
export function apolloToRawLead(person: ApolloPerson): RawLead {
  const org = person.organization ?? null;
  const email = isLockedEmail(person.email) ? null : (person.email ?? null);

  return {
    firstName: person.first_name ?? null,
    lastName: person.last_name ?? null,
    fullName: person.name ?? null,
    title: person.title ?? null,
    // §6's "concrete facts about this specific business" — the prospect's own
    // words about themselves, which no mail merge can produce.
    headline: person.headline ?? null,
    email,
    linkedinUrl: person.linkedin_url ?? null,
    city: person.city ?? null,
    country: person.country ?? null,
    company: org
      ? {
          name: org.name ?? null,
          domain: org.primary_domain ?? null,
          website: org.website_url ?? null,
          industry: org.industry ?? null,
          sizeBucket: sizeBucket(org.estimated_num_employees),
          city: join(org.city, org.state),
          country: org.country ?? null,
          description: org.short_description ?? org.seo_description ?? null,
          keywords: org.keywords ?? null,
          foundedYear:
            org.founded_year === null || org.founded_year === undefined
              ? null
              : String(org.founded_year),
          fundingStage: org.latest_funding_stage ?? null,
        }
      : null,
    // §3.2: "if you cannot say where a contact came from, you cannot defend the
    // send." Apollo's person id is the whole provenance — it is stable, and it
    // is what a support ticket to Apollo would quote.
    sourceDetail: person.id ? `apollo:${person.id}` : "apollo",
    raw: person,
  };
}

export interface ApolloSourceOptions {
  /** Injected in tests so the unit suite stays hermetic (no network in `npm run test`). */
  client?: ApolloClient;
}

export function createApolloSource(
  options: ApolloSourceOptions = {},
): LeadSource<ApolloSearchParams> {
  function client(): ApolloClient {
    if (options.client) return options.client;
    const key = serverEnv().APOLLO_API_KEY;
    if (!key) throw new Error("APOLLO_API_KEY is not set.");
    return createApolloClient({ apiKey: key });
  }

  return {
    id: "apollo",
    name: "Apollo",
    description:
      "Search Apollo's B2B database by title, seniority, headcount and location. Locked emails are never imported — reveal them deliberately, one export credit each.",
    consentBasis: "legitimate_interest",
    paramsSchema: apolloSearchParamsSchema,

    availability(): SourceAvailability {
      // A value, not a throw: the picker lists every adapter and greys out the
      // ones that are not ready, which needs an answer rather than an error.
      const key = options.client ? "injected" : serverEnv().APOLLO_API_KEY;
      return key
        ? { configured: true }
        : {
            configured: false,
            reason:
              "Set APOLLO_API_KEY to enable. The master key is at Apollo → Settings → Integrations → API.",
          };
    },

    async *search(
      params: ApolloSearchParams,
      ctx: SourceContext,
    ): AsyncIterable<RawLead> {
      const apollo = client();
      const perPage = Math.min(params.limit, APOLLO_MAX_PER_PAGE);
      let yielded = 0;

      for (let page = 1; yielded < params.limit; page += 1) {
        if (ctx.signal?.aborted) return;

        const result = await apollo.search(
          {
            page,
            perPage,
            ...(params.titles ? { personTitles: params.titles } : {}),
            ...(params.seniorities ? { personSeniorities: params.seniorities } : {}),
            ...(params.personLocations
              ? { personLocations: params.personLocations }
              : {}),
            ...(params.organizationLocations
              ? { organizationLocations: params.organizationLocations }
              : {}),
            ...(params.domains ? { organizationDomains: params.domains } : {}),
            ...(params.employeeRanges ? { employeeRanges: params.employeeRanges } : {}),
            ...(params.keywords ? { keywords: params.keywords } : {}),
          },
          ctx.signal,
        );

        // An empty page is the end of the result set. Apollo's `total_pages`
        // agrees, but only after the first call — trusting the page itself
        // means the loop terminates even when pagination is absent.
        if (result.people.length === 0) return;

        for (const person of result.people) {
          if (yielded >= params.limit) return;
          if (ctx.signal?.aborted) return;

          let record = person;

          if (params.revealEmails && (isLockedEmail(person.email) || !person.email)) {
            // One export credit. Only reached for rows that will be kept, and
            // only when the operator asked for it.
            const matched = await apollo.match(
              {
                id: person.id ?? null,
                firstName: person.first_name ?? null,
                lastName: person.last_name ?? null,
                domain: person.organization?.primary_domain ?? null,
              },
              ctx.signal,
            );
            // Apollo can answer the match and still have nothing to give. The
            // search record is kept in that case: a name and a LinkedIn URL is
            // worse than an email, and better than nothing.
            if (matched?.email && !isLockedEmail(matched.email)) record = matched;
          }

          const lead = apolloToRawLead(record);
          if (params.requireEmail && !lead.email) continue;

          yielded += 1;
          yield lead;
        }

        if (
          result.totalPages !== null &&
          result.totalPages !== undefined &&
          page >= result.totalPages
        ) {
          return;
        }
      }
    },
  };
}

export const apolloSource = createApolloSource();
