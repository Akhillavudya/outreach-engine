import { z } from "zod";

import { createHttpClient, HttpError, type HttpClient } from "./http";

/**
 * Apollo's people API — `PLAN.md` §3.1: "Licensed B2B data providers with real,
 * paid APIs. Filter by title, headcount, industry, geo, keywords — exactly the
 * filters the operator wants, legitimately."
 *
 * Two endpoints, and the difference between them is the whole cost model:
 *
 *   `mixed_people/search`  finds people. Costs a search credit per page.
 *                          Locked email addresses come back as the literal
 *                          string `email_not_unlocked@domain.com`.
 *   `people/match`         reveals one person's email. Costs an export credit
 *                          *per person*, which is the expensive one.
 *
 * So search is always run and match is opt-in — see `revealEmails` on the
 * adapter. A run that silently spent a credit per row would be indefensible on
 * a plan whose monthly allowance is countable on two hands.
 *
 * Built on `createHttpClient` rather than an SDK for §0 rule 6's reason: every
 * network call needs a timeout, a retry policy and error mapping, and Apollo's
 * own client brings its own opinions about all three.
 */

const BASE_URL = "https://api.apollo.io/api/v1/";

/**
 * The placeholder Apollo substitutes for an address the plan has not unlocked.
 *
 * It is a syntactically valid address at the company's real domain, so nothing
 * downstream would reject it — it would import, verify as `valid` against the
 * company's MX, and bounce on the first send. It has to be caught here.
 */
const LOCKED_EMAIL = "email_not_unlocked@domain.com";

export function isLockedEmail(value: string | null | undefined): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === LOCKED_EMAIL;
}

/**
 * Only the fields that are read.
 *
 * Everything is `nullish` because Apollo omits a key on one record and sends
 * `null` for it on the next; neither means the record is unusable. `z.object`
 * strips what is not named, and the untouched payload is kept separately on
 * `companies.raw` for re-parsing later, so a field Apollo adds is never lost by
 * being absent from this schema.
 */
const organizationSchema = z.object({
  id: z.string().nullish(),
  name: z.string().nullish(),
  website_url: z.string().nullish(),
  primary_domain: z.string().nullish(),
  industry: z.string().nullish(),
  estimated_num_employees: z.number().nullish(),
  short_description: z.string().nullish(),
  seo_description: z.string().nullish(),
  keywords: z.array(z.string()).nullish(),
  /** A number in most payloads, a string in a few. Normalised downstream. */
  founded_year: z.union([z.number(), z.string()]).nullish(),
  city: z.string().nullish(),
  state: z.string().nullish(),
  country: z.string().nullish(),
  /** Present on funded companies only, which is exactly the signal §6 wants. */
  latest_funding_stage: z.string().nullish(),
});

export const apolloPersonSchema = z.object({
  id: z.string().nullish(),
  first_name: z.string().nullish(),
  last_name: z.string().nullish(),
  name: z.string().nullish(),
  title: z.string().nullish(),
  headline: z.string().nullish(),
  email: z.string().nullish(),
  /** Apollo's own confidence: `verified`, `guessed`, `unavailable`, … */
  email_status: z.string().nullish(),
  linkedin_url: z.string().nullish(),
  city: z.string().nullish(),
  state: z.string().nullish(),
  country: z.string().nullish(),
  organization: organizationSchema.nullish(),
  /** Set on `people/match` responses when personal emails were requested. */
  personal_emails: z.array(z.string()).nullish(),
});

export type ApolloPerson = z.infer<typeof apolloPersonSchema>;
export type ApolloOrganization = z.infer<typeof organizationSchema>;

const paginationSchema = z.object({
  page: z.number().nullish(),
  per_page: z.number().nullish(),
  total_entries: z.number().nullish(),
  total_pages: z.number().nullish(),
});

/**
 * `mixed_people/search` splits its answer in two: `contacts` are records
 * already in the operator's Apollo account, `people` are the rest of the
 * database. Both are prospects and the caller wants both.
 */
const searchResponseSchema = z.object({
  contacts: z.array(apolloPersonSchema).nullish(),
  people: z.array(apolloPersonSchema).nullish(),
  pagination: paginationSchema.nullish(),
});

const matchResponseSchema = z.object({
  person: apolloPersonSchema.nullish(),
});

/** Apollo's per-page ceiling. Asking for more is a 422, not a larger page. */
export const APOLLO_MAX_PER_PAGE = 100;

export interface ApolloSearchRequest {
  /** Job titles, matched loosely by Apollo. `["Founder", "CTO"]`. */
  personTitles?: readonly string[];
  /** `owner`, `founder`, `c_suite`, `vp`, `head`, `director`, `manager`, … */
  personSeniorities?: readonly string[];
  /** Where the *person* is. `["India", "San Francisco, California"]`. */
  personLocations?: readonly string[];
  /** Where the *company* is headquartered. */
  organizationLocations?: readonly string[];
  /** Restricts the search to these company domains. */
  organizationDomains?: readonly string[];
  /** Headcount bands, each `"min,max"`. `["1,10", "11,50"]`. */
  employeeRanges?: readonly string[];
  /** Free text, matched against the person and their company. */
  keywords?: string;
  /** 1-based. */
  page: number;
  perPage: number;
}

export interface ApolloSearchResult {
  people: ApolloPerson[];
  totalEntries: number | null;
  totalPages: number | null;
}

export interface ApolloClientOptions {
  apiKey: string;
  http?: HttpClient;
}

export interface ApolloClient {
  search(request: ApolloSearchRequest, signal?: AbortSignal): Promise<ApolloSearchResult>;
  /**
   * Reveals one person's work email. Costs an export credit whether or not an
   * address comes back, so callers must only reach this for rows they intend
   * to keep.
   */
  match(
    person: {
      id?: string | null;
      firstName?: string | null;
      lastName?: string | null;
      domain?: string | null;
    },
    signal?: AbortSignal,
  ): Promise<ApolloPerson | null>;
  /** One cheap call that proves the key works. Used by `--check`. */
  ping(signal?: AbortSignal): Promise<{ totalEntries: number | null }>;
}

/**
 * Turns Apollo's authentication and quota failures into a sentence an operator
 * can act on.
 *
 * A key that is simply wrong and a key that is real but whose plan does not
 * include this endpoint both arrive as a 4xx, and only the response body says
 * which — that is why `HttpError` carries it.
 */
export function describeApolloError(error: unknown): string {
  if (!(error instanceof HttpError)) {
    return error instanceof Error ? error.message : String(error);
  }

  const body = error.context.body ? ` Apollo said: ${error.context.body}` : "";
  switch (error.context.status) {
    case 401:
      return `Apollo rejected the API key. Check APOLLO_API_KEY against Settings → Integrations → API, and that the key is from this Apollo account.${body}`;
    case 403:
      return `Apollo accepted the key but refused the request. Most likely the key's scopes: it needs \`mixed_people/api_search\`, plus \`people/match\` for --reveal-emails. Otherwise the endpoint is not on this plan.${body}`;
    case 422:
      return `Apollo rejected the search parameters.${body}`;
    case 429:
      return `Apollo's rate limit or credit allowance is exhausted. It resets hourly and daily; try a smaller --limit.${body}`;
    default:
      return `${error.message}${body}`;
  }
}

export function createApolloClient(options: ApolloClientOptions): ApolloClient {
  const http =
    options.http ??
    createHttpClient({
      baseUrl: BASE_URL,
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        // Apollo's own docs send this; their edge caches a repeated search
        // body otherwise, which for a paged crawl means page 2 arriving twice.
        "cache-control": "no-cache",
        // A key in a query string lands in every access log between here and
        // Apollo. Their API takes it as a header, so it goes in a header.
        "x-api-key": options.apiKey,
      },
      timeoutMs: 30_000,
      // Apollo rate-limits per minute, per hour and per day. A burst that trips
      // the minute bucket costs the whole run, so keep a gap between pages.
      minIntervalMs: 400,
      retry: { attempts: 3, baseDelayMs: 2_000, maxDelayMs: 20_000 },
    });

  /** Apollo ignores an empty array but 422s on some empty strings. */
  function list(values: readonly string[] | undefined): string[] | undefined {
    const cleaned = (values ?? []).map((v) => v.trim()).filter((v) => v.length > 0);
    return cleaned.length > 0 ? cleaned : undefined;
  }

  return {
    async search(request, signal): Promise<ApolloSearchResult> {
      const payload = await http.request({
        path: "mixed_people/search",
        method: "POST",
        schema: searchResponseSchema,
        ...(signal ? { signal } : {}),
        body: JSON.stringify({
          person_titles: list(request.personTitles),
          person_seniorities: list(request.personSeniorities),
          person_locations: list(request.personLocations),
          organization_locations: list(request.organizationLocations),
          q_organization_domains_list: list(request.organizationDomains),
          organization_num_employees_ranges: list(request.employeeRanges),
          q_keywords: request.keywords?.trim() || undefined,
          page: request.page,
          per_page: Math.min(request.perPage, APOLLO_MAX_PER_PAGE),
        }),
      });

      return {
        people: [...(payload.contacts ?? []), ...(payload.people ?? [])],
        totalEntries: payload.pagination?.total_entries ?? null,
        totalPages: payload.pagination?.total_pages ?? null,
      };
    },

    async match(person, signal): Promise<ApolloPerson | null> {
      const payload = await http.request({
        path: "people/match",
        method: "POST",
        schema: matchResponseSchema,
        ...(signal ? { signal } : {}),
        body: JSON.stringify({
          id: person.id ?? undefined,
          first_name: person.firstName ?? undefined,
          last_name: person.lastName ?? undefined,
          domain: person.domain ?? undefined,
          // §3.2: a work address is the lawful-basis case this system can
          // defend. A personal Gmail found by a data broker is not, and asking
          // for one also costs more.
          reveal_personal_emails: false,
          reveal_phone_number: false,
        }),
      });

      return payload.person ?? null;
    },

    async ping(signal): Promise<{ totalEntries: number | null }> {
      // One record of a deliberately broad search: the cheapest request that
      // still exercises authentication, the plan check and the response shape.
      const result = await this.search({ page: 1, perPage: 1 }, signal);
      return { totalEntries: result.totalEntries };
    },
  };
}
