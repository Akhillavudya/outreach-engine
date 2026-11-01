import { z } from "zod";

import {
  createHunterClient,
  HUNTER_MAX_LIMIT,
  type HunterClient,
  type HunterDiscoveredCompany,
  type HunterDomainSearch,
  type HunterFoundEmail,
} from "@/server/clients/hunter";
import { serverEnv } from "@/env";

import { timezoneForCountry } from "./timezones";
import type { LeadSource, RawLead, SourceAvailability, SourceContext } from "./types";

/**
 * Hunter as a {@link LeadSource} — `PLAN.md` §3.1: "Email discovery +
 * verification from a company domain."
 *
 * It works in one of two modes, and which one is in use is decided by whether
 * the operator already knows the companies.
 *
 *  - **Given `domains`**, it answers "here are twelve companies I care about —
 *    who works there and how do I reach them". The domains come from a funding
 *    announcement, a job board, or an Apollo export.
 *  - **Given `discover`**, it answers "find me small B2B companies in India
 *    that are hiring" first, and then the same question for each one. Hunter's
 *    `discover` endpoint is free on every plan, so this mode costs no more than
 *    the first — and usually less, because it can see which companies Hunter
 *    holds nobody for and skip them. See {@link discoverDomains}.
 *
 * The schema requires exactly one of the two.
 *
 * Consent basis is `public_listing`, and unlike the other adapters that is not
 * a judgement call: `domain-search` returns, for every address, the public URLs
 * it was found on. §3.2 asks where a contact came from and this adapter can
 * answer with a link. The first source URL is recorded in `sourceDetail`.
 *
 * Generic addresses (`info@`, `sales@`, `careers@`) are excluded by default at
 * the API rather than filtered afterwards — a request that never asks for them
 * does not spend credits on them, and §6's whole approach depends on writing to
 * a named person.
 */

export const hunterSearchParamsSchema = z
  .object({
    /**
     * Company domains. `"https://acme.com/about"` is reduced to `acme.com`.
     *
     * Optional, because Hunter has a second half: when this is absent, `discover`
     * finds the companies first. Exactly one of the two must be given.
     */
    domains: z.array(z.string().trim().min(1)).max(100).optional(),
    /**
     * Find the companies instead of being told them.
     *
     * `discover` is free on every Hunter plan and returns, per company, how many
     * addresses Hunter actually holds. That is the whole reason this exists: a
     * `domain-search` costs a credit for every domain that has anybody, so the
     * companies Hunter knows nobody at are pure waste, and discovery is what
     * makes them skippable before the credit is spent.
     */
    discover: z
      .object({
        /**
         * Natural language, as an *alternative* to the filters below.
         *
         * Hunter does not combine the two: when `query` is present it discards
         * every structured filter and substitutes its own reading of the
         * sentence. Measured 2026-09-17 — `query` plus `country: IN` plus
         * headcount `1-10,11-50` came back as `filters: { headcount: [1-10 …
         * 501-1000] }` with no country at all, 12.2M results instead of 347k,
         * and a first page of American restaurant franchises. The schema
         * forbids the combination rather than quietly widening a search the
         * operator is about to spend credits against.
         */
        query: z.string().trim().min(1).optional(),
        headcount: z.array(z.string().trim().min(1)).max(8).optional(),
        countries: z.array(z.string().trim().length(2)).max(10).optional(),
        industries: z.array(z.string().trim().min(1)).max(10).optional(),
        keywords: z.array(z.string().trim().min(1)).max(20).optional(),
        /** Hunter's company taxonomy, e.g. "privately held". */
        companyTypes: z.array(z.string().trim().min(1)).max(10).optional(),
        /**
         * Kinds of organisation to drop.
         *
         * Worth having because `emails_count` is a count of *published*
         * addresses, so universities, government bodies and NGOs dominate any
         * list ranked by contactability while being the least likely to have a
         * founder who buys anything. Excluding them at the API is cheaper and
         * more honest than pattern-matching `.ac.in` afterwards.
         */
        excludeCompanyTypes: z.array(z.string().trim().min(1)).max(10).optional(),
        hiring: z.boolean().optional(),
        /**
         * How many discovered companies to carry into `domain-search`.
         *
         * Applied here rather than sent as Hunter's `limit`, which is premium
         * only — a free key always receives a page of 100 however it asks. So
         * this *is* the spend control: it caps how many paid calls follow.
         */
        maxCompanies: z.number().int().positive().max(100).default(25),
      })
      .refine(
        (d) =>
          !d.query ||
          !(d.headcount ?? d.countries ?? d.industries ?? d.keywords ?? d.hiring),
        {
          message:
            "Hunter ignores every filter when a query is given. Use --discover on its own, or the filters without it.",
        },
      )
      .optional(),
    /** `junior`, `senior`, `executive`. Omitted means every seniority. */
    seniority: z
      .array(z.enum(["junior", "senior", "executive"]))
      .max(3)
      .optional(),
    /** `executive`, `it`, `management`, `sales`, `marketing`, `hr`, … */
    department: z.array(z.string().trim().min(1)).max(12).optional(),
    /**
     * Include role addresses such as `info@`.
     *
     * Off by default. They are cheap to ask for and almost always the wrong
     * target: nobody owns them, and a cold pitch to `info@` is the archetype of
     * the mail this system is built not to send.
     */
    includeGeneric: z.boolean().default(false),
    /** Hunter's own deliverability score, 0–100. Rows below this are skipped. */
    minConfidence: z.number().int().min(0).max(100).default(0),
    /**
     * How many people to keep from each company. Null keeps everyone.
     *
     * The cap exists because a search credit buys a *company*, not a person:
     * Hunter charges once for `domain-search` and then answers with everybody
     * it holds there, which on a fifty-person company is comfortably twenty
     * addresses. Left uncapped, a run with `limit: 22` could spend two credits
     * and fill all twenty-two slots from two companies — and writing to five
     * colleagues at one address is both a worse pitch and the fastest way to
     * be reported as spam by a single annoyed recipient.
     *
     * With `perCompany: 1` the run instead reaches twenty-two companies, and
     * {@link rankForOutreach} decides which one person that is.
     */
    perCompany: z.number().int().positive().max(100).nullable().default(null),
    /** Total across every domain, not per domain. */
    limit: z.number().int().positive().max(1_000),
  })
  .refine((v) => Boolean(v.domains?.length) !== Boolean(v.discover), {
    message: "Give either domains or discover, not both and not neither.",
  });

export type HunterSearchParams = z.infer<typeof hunterSearchParamsSchema>;

/**
 * Reduces whatever the operator pasted to a bare hostname.
 *
 * Hunter 422s on a full URL, and a run that dies on row three of a
 * hand-assembled domain list because one of them was copied from the address
 * bar is a bad trade for four lines of code.
 */
export function toDomain(value: string): string | null {
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return null;
  const withoutScheme = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  const host = withoutScheme.split(/[/?#]/)[0]?.replace(/^www\./, "") ?? "";
  // A hostname, not a validator: Hunter is the authority on what it accepts,
  // and this only has to stop a URL or an email address reaching it as-is.
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(host) ? host : null;
}

/**
 * Maps one Hunter address onto {@link RawLead}.
 *
 * Exported for the test suite and the `--dry-run` path.
 */
export function hunterToRawLead(
  found: HunterFoundEmail,
  domain: HunterDomainSearch,
): RawLead {
  const firstSource = found.sources?.find((source) => source.uri)?.uri ?? null;
  const confidence = typeof found.confidence === "number" ? found.confidence : null;

  return {
    firstName: found.first_name ?? null,
    lastName: found.last_name ?? null,
    title: found.position ?? null,
    email: found.value ?? null,
    phone: found.phone_number ?? null,
    linkedinUrl: found.linkedin ?? null,
    city: domain.city ?? null,
    country: domain.country ?? null,
    /*
     * Derived, because Hunter has no timezone field — only the company's
     * country. Without it `resolveTimezone` falls back to the mailbox's zone
     * and a London lead is written to on Kolkata's clock. See `./timezones`
     * for what the mapping can and cannot promise.
     */
    timezone: timezoneForCountry(domain.country),
    company: {
      name: domain.organization ?? null,
      domain: domain.domain ?? null,
      website: domain.domain ? `https://${domain.domain}` : null,
      industry: domain.industry ?? null,
      sizeBucket: domain.headcount ?? null,
      city: domain.city ?? null,
      country: domain.country ?? null,
      description: domain.description ?? null,
      // Hunter's `technologies` is the same *kind* of fact as Apollo's
      // `keywords` — something specific and checkable about this business —
      // and `brief.ts` reads the column, not the provider that filled it.
      keywords: domain.technologies ?? null,
    },
    // §3.2's answer, and for this adapter it is a URL a human can open.
    sourceDetail: firstSource
      ? `hunter:${domain.domain ?? "?"} — found on ${firstSource}`
      : `hunter:${domain.domain ?? "?"}${confidence === null ? "" : ` (confidence ${confidence})`}`,
    // Kept whole on `companies.raw` for re-parsing later. Both halves are here
    // because the company facts and the address facts arrive in one call and
    // separating them would lose which domain answer produced this address.
    raw: { domain, email: found },
  };
}

export interface HunterSourceOptions {
  /** Injected in tests so the unit suite stays hermetic. */
  client?: HunterClient;
}

/**
 * Turns a description of a company into the domains worth spending a credit on.
 *
 * Two things are happening here, and the second is the point:
 *
 *  1. `discover` is called once. It is free, so this costs nothing.
 *  2. Companies Hunter holds **no personal addresses** for are dropped before
 *     any of them reaches `domain-search`.
 *
 * Without (2) a fifty-credit allowance is spent on whatever order Hunter
 * happened to return, including companies with nothing but an `info@`. With it,
 * every credit buys a named human. `emails_count` is Hunter's own count for the
 * domain, so this is its answer about its own data, not a guess.
 *
 * Ordering is by personal addresses descending: if the run's limit is reached
 * early, it is reached on the companies with the most people to write to.
 */
async function discoverDomains(
  hunter: HunterClient,
  params: HunterSearchParams,
  ctx: SourceContext,
): Promise<readonly string[]> {
  const wanted = params.discover;
  if (!wanted) return [];

  const companies = await hunter.discover(
    {
      ...(wanted.query ? { query: wanted.query } : {}),
      ...(wanted.headcount ? { headcount: wanted.headcount } : {}),
      ...(wanted.countries ? { countries: wanted.countries } : {}),
      ...(wanted.industries ? { industries: wanted.industries } : {}),
      ...(wanted.keywords ? { keywords: wanted.keywords } : {}),
      ...(wanted.companyTypes ? { companyTypes: wanted.companyTypes } : {}),
      ...(wanted.excludeCompanyTypes
        ? { excludeCompanyTypes: wanted.excludeCompanyTypes }
        : {}),
      ...(wanted.hiring !== undefined ? { hiring: wanted.hiring } : {}),
      limit: wanted.maxCompanies,
    },
    ctx.signal,
  );

  return selectDiscoverable(companies, {
    includeGeneric: params.includeGeneric,
    maxCompanies: wanted.maxCompanies,
  }).map((company) => company.domain as string);
}

/**
 * The companies a run will actually pay to search, in the order it will do it.
 *
 * Exported so the CLI's free preview can print exactly this list: a preview
 * that selects differently from the run it previews is worse than no preview,
 * because the operator budgets against a number that will not happen.
 */
export function selectDiscoverable(
  companies: readonly HunterDiscoveredCompany[],
  options: { includeGeneric: boolean; maxCompanies: number },
): readonly HunterDiscoveredCompany[] {
  // `includeGeneric` widens what counts as reachable: with it on, a domain
  // whose only addresses are role accounts is still worth the call.
  const reachable = (company: HunterDiscoveredCompany): number =>
    options.includeGeneric
      ? (company.emails_count?.total ?? 0)
      : (company.emails_count?.personal ?? 0);

  /*
   * Hunter's own order is kept, and that is a correction.
   *
   * This used to sort by `reachable` descending, on the reasoning that a run
   * cut short by its limit should at least have spent its credits where the
   * most people were. Measured against a real list on 2026-09-17, that
   * reasoning was backwards: `emails_count` counts addresses Hunter has
   * *published sources* for, which tracks how much a body writes on the open
   * web, not how many people work there. Ranking by it put universities,
   * government agencies and NGOs at the top — 98, 77, 54 addresses — and
   * pushed the actual small companies below the cut. Hunter's relevance order
   * already reflects the filters that were asked for; reordering it only
   * substituted a worse objective.
   */
  return companies
    .filter((company) => company.domain && reachable(company) > 0)
    .slice(0, options.maxCompanies);
}

/** Hunter's own `seniority` values, best first. */
const SENIORITY_RANK: Readonly<Record<string, number>> = {
  executive: 0,
  senior: 1,
  junior: 2,
};

/**
 * Titles that mean "can decide to hire you", for the common case where Hunter
 * knows the person's position but left `seniority` null.
 *
 * Measured against real `domain-search` answers: `seniority` is absent far more
 * often than `position` is, so ranking on `seniority` alone pushes a founder
 * whose record happens to be thin below a junior whose record is complete —
 * which is the exact opposite of what the ranking is for. Ordered most senior
 * first and tested in order, so "Head of Engineering" scores on `head of`
 * rather than falling through.
 */
const DECIDER_TITLES: readonly (readonly [RegExp, number])[] = [
  [/\b(founder|co-?founder|owner|proprietor)\b/, 0],
  [/\b(ceo|cto|coo|cmo|cfo|cpo|chief)\b/, 0],
  [/\b(president|managing director|partner)\b/, 0],
  [/\b(vp|vice president|head of|director)\b/, 1],
  [/\b(manager|lead|principal)\b/, 1],
];

/**
 * How senior one address looks, lowest number first. Unknown sorts last.
 *
 * `seniority` is Hunter's own judgement and is trusted when present; the title
 * is only consulted when it is not. Both failing means rank 3, which sorts
 * below every classified person but still above nothing — an unclassified
 * address is a worse guess, not a disqualification, and on a small company it
 * is sometimes the only address there is.
 */
function seniorityRank(email: HunterFoundEmail): number {
  const declared = email.seniority?.trim().toLowerCase();
  if (declared && declared in SENIORITY_RANK) return SENIORITY_RANK[declared]!;

  const position = email.position?.trim().toLowerCase();
  if (position) {
    for (const [pattern, rank] of DECIDER_TITLES) {
      if (pattern.test(position)) return rank;
    }
  }

  return 3;
}

/**
 * The people at one company, ordered by who is worth writing to first.
 *
 * Seniority decides it, and deliverability only breaks ties: a founder on a
 * confidence of 72 is a better use of the one slot than a support agent on 99,
 * because the pitch needs somebody who can say yes more than it needs a
 * guaranteed inbox. Among people of equal seniority the most deliverable
 * address wins, and among those Hunter's own order is kept — `sort` is stable,
 * so this never reshuffles two addresses it has no reason to separate.
 *
 * Exported so the test suite can assert the order directly, without inferring
 * it from which lead a capped run happened to yield.
 */
export function rankForOutreach(
  emails: readonly HunterFoundEmail[],
): readonly HunterFoundEmail[] {
  return [...emails].sort((a, b) => {
    const bySeniority = seniorityRank(a) - seniorityRank(b);
    if (bySeniority !== 0) return bySeniority;
    return (b.confidence ?? 0) - (a.confidence ?? 0);
  });
}

export function createHunterSource(
  options: HunterSourceOptions = {},
): LeadSource<HunterSearchParams> {
  function client(): HunterClient {
    if (options.client) return options.client;
    const key = serverEnv().HUNTER_API_KEY;
    if (!key) throw new Error("HUNTER_API_KEY is not set.");
    return createHunterClient({ apiKey: key });
  }

  return {
    id: "hunter",
    name: "Hunter",
    description:
      "Find the people behind a list of company domains, with the public page each address was found on. Role addresses like info@ are excluded unless you ask for them.",
    consentBasis: "public_listing",
    paramsSchema: hunterSearchParamsSchema,

    availability(): SourceAvailability {
      const key = options.client ? "injected" : serverEnv().HUNTER_API_KEY;
      return key
        ? { configured: true }
        : {
            configured: false,
            reason: "Set HUNTER_API_KEY to enable. Your key is at hunter.io → API keys.",
          };
    },

    async *search(
      params: HunterSearchParams,
      ctx: SourceContext,
    ): AsyncIterable<RawLead> {
      const hunter = client();
      let yielded = 0;

      const domains = params.domains ?? (await discoverDomains(hunter, params, ctx));

      for (const raw of domains) {
        if (yielded >= params.limit) return;
        if (ctx.signal?.aborted) return;

        const domain = toDomain(raw);
        // Skipped rather than thrown: one unusable entry in a list of forty
        // must not cost the other thirty-nine their search credits.
        if (!domain) continue;

        const result = await hunter.domainSearch(
          {
            domain,
            /*
             * Always ask for the maximum, whatever the run's own limit is.
             *
             * Hunter charges per query that returns anything, not per address
             * returned, and `limit` does not change the price. Asking for
             * `params.limit - yielded` therefore paid full price for a partial
             * answer — and worse, `minConfidence` filters *after* the call, so
             * a small ask could spend the credit and then discard every row it
             * bought. The yield cap below is what honours the run's limit.
             */
            limit: HUNTER_MAX_LIMIT,
            ...(params.includeGeneric ? {} : { type: "personal" as const }),
            ...(params.seniority ? { seniority: params.seniority.join(",") } : {}),
            ...(params.department ? { department: params.department.join(",") } : {}),
          },
          ctx.signal,
        );

        /*
         * Filter, then rank, then cap — and that order is load-bearing.
         *
         * `minConfidence` has to apply before the cap rather than inside the
         * yield loop as it used to: with `perCompany: 1` the old order could
         * pick the single most senior person, discard them for being below the
         * threshold, and yield nobody — having already paid for a company that
         * had a perfectly good second choice.
         */
        const usable = (result.emails ?? []).filter(
          (found) =>
            Boolean(found.value) &&
            !(
              typeof found.confidence === "number" &&
              found.confidence < params.minConfidence
            ),
        );

        const chosen =
          params.perCompany === null
            ? usable
            : rankForOutreach(usable).slice(0, params.perCompany);

        for (const found of chosen) {
          if (yielded >= params.limit) return;
          yielded += 1;
          yield hunterToRawLead(found, result);
        }
      }
    },
  };
}

export const hunterSource = createHunterSource();
