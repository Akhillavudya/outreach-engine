import { z } from "zod";

import { createHttpClient, HttpError, type HttpClient } from "./http";

/**
 * Hunter's v2 API — `PLAN.md` §3.1: "Email discovery + verification from a
 * company domain."
 *
 * Hunter answers a different question from Apollo, and the difference decides
 * when each is the right tool. Apollo is asked *who* — find me founders of
 * seed-stage startups in Bangalore. Hunter is asked *how do I reach the people
 * at this company* — the operator already has the company, from a funding
 * announcement, a job board, or a conversation.
 *
 * Three endpoints are used:
 *
 *   `domain-search`  every published address at a domain, with the page each
 *                    one was found on. Costs a search credit per call.
 *   `email-verifier` one address, checked from Hunter's own infrastructure.
 *                    Costs a verification credit, and backs the Hunter
 *                    `EmailVerifier` in `verification/hunter.ts`.
 *   `discover`       companies matching a description — headcount, country,
 *                    industry, keywords, hiring. **Free on every plan**, and
 *                    the half that answers "which companies at all". Returns
 *                    each company's `emails_count`, so a caller can skip the
 *                    domains Hunter holds nobody for and spend a credit only
 *                    where there is someone to find.
 *   `account`        quota and plan. Free, and the only way to see what a run
 *                    is about to spend before it spends it.
 *
 * That `domain-search` returns a `sources[]` array of public URLs is why the
 * adapter records `public_listing` as its consent basis: §3.2 asks where a
 * contact came from, and here the answer is a page anyone can open.
 */

const BASE_URL = "https://api.hunter.io/v2/";

const sourceSchema = z.object({
  domain: z.string().nullish(),
  uri: z.string().nullish(),
  extracted_on: z.string().nullish(),
  last_seen_on: z.string().nullish(),
  still_on_page: z.boolean().nullish(),
});

const foundEmailSchema = z.object({
  value: z.string().nullish(),
  /** `personal` (a named human) or `generic` (`info@`, `sales@`). */
  type: z.string().nullish(),
  /** 0–100. Hunter's own confidence that the address is deliverable. */
  confidence: z.number().nullish(),
  first_name: z.string().nullish(),
  last_name: z.string().nullish(),
  position: z.string().nullish(),
  seniority: z.string().nullish(),
  department: z.string().nullish(),
  linkedin: z.string().nullish(),
  twitter: z.string().nullish(),
  phone_number: z.string().nullish(),
  sources: z.array(sourceSchema).nullish(),
  verification: z
    .object({ date: z.string().nullish(), status: z.string().nullish() })
    .nullish(),
});

const domainSearchSchema = z.object({
  data: z.object({
    domain: z.string().nullish(),
    disposable: z.boolean().nullish(),
    webmail: z.boolean().nullish(),
    /** The domain accepts mail to any local part — §3.1's `catch_all`. */
    accept_all: z.boolean().nullish(),
    pattern: z.string().nullish(),
    organization: z.string().nullish(),
    description: z.string().nullish(),
    industry: z.string().nullish(),
    twitter: z.string().nullish(),
    linkedin: z.string().nullish(),
    technologies: z.array(z.string()).nullish(),
    country: z.string().nullish(),
    state: z.string().nullish(),
    city: z.string().nullish(),
    headcount: z.string().nullish(),
    company_type: z.string().nullish(),
    emails: z.array(foundEmailSchema).nullish(),
  }),
  meta: z
    .object({
      results: z.number().nullish(),
      limit: z.number().nullish(),
      offset: z.number().nullish(),
    })
    .nullish(),
});

const discoveredCompanySchema = z.object({
  domain: z.string().nullish(),
  organization: z.string().nullish(),
  emails_count: z
    .object({
      personal: z.number().nullish(),
      generic: z.number().nullish(),
      total: z.number().nullish(),
    })
    .nullish(),
});

const discoverSchema = z.object({
  data: z.array(discoveredCompanySchema).default([]),
  meta: z
    .object({
      results: z.number().nullish(),
      limit: z.number().nullish(),
      offset: z.number().nullish(),
    })
    .nullish(),
});

const verifierSchema = z.object({
  data: z.object({
    /** `valid`, `invalid`, `accept_all`, `webmail`, `disposable`, `unknown`. */
    status: z.string().nullish(),
    /** The older three-way verdict: `deliverable`, `undeliverable`, `risky`. */
    result: z.string().nullish(),
    score: z.number().nullish(),
    email: z.string().nullish(),
    regexp: z.boolean().nullish(),
    gibberish: z.boolean().nullish(),
    disposable: z.boolean().nullish(),
    webmail: z.boolean().nullish(),
    mx_records: z.boolean().nullish(),
    smtp_server: z.boolean().nullish(),
    smtp_check: z.boolean().nullish(),
    accept_all: z.boolean().nullish(),
    block: z.boolean().nullish(),
  }),
});

/**
 * Hunter has changed the shape of this payload over time: older accounts
 * report one `calls` budget, newer ones split searches from verifications.
 * Both are optional so that a third shape does not turn the key check into a
 * parse error — the point of the call is to prove the key authenticates.
 */
const accountSchema = z.object({
  data: z.object({
    email: z.string().nullish(),
    plan_name: z.string().nullish(),
    reset_date: z.string().nullish(),
    calls: z
      .object({ used: z.number().nullish(), available: z.number().nullish() })
      .nullish(),
    requests: z
      .object({
        searches: z
          .object({ used: z.number().nullish(), available: z.number().nullish() })
          .nullish(),
        verifications: z
          .object({ used: z.number().nullish(), available: z.number().nullish() })
          .nullish(),
      })
      .nullish(),
  }),
});

export type HunterFoundEmail = z.infer<typeof foundEmailSchema>;
export type HunterDomainSearch = z.infer<typeof domainSearchSchema>["data"];
export type HunterVerification = z.infer<typeof verifierSchema>["data"];
export type HunterAccount = z.infer<typeof accountSchema>["data"];
export type HunterDiscoveredCompany = z.infer<typeof discoveredCompanySchema>;

/** Hunter's documented per-call ceiling on `domain-search`, for paid plans. */
export const HUNTER_MAX_LIMIT = 100;

/**
 * What to ask for when the plan's real ceiling is unknown.
 *
 * Hunter's documented maximum is 100, but the true limit is per plan and the
 * free one is 10 — asking for more is a 400, not a clamp. Measured against the
 * live API on 2026-09-17, that rejection is **billed**: a run of twelve domains
 * that asked for 100, was refused, and retried at 10 consumed 24 search
 * credits rather than 12, on an allowance of 50 a month.
 *
 * So the default is the value every plan accepts. A paid key can raise it with
 * `maxPerCall` and lose nothing, because credits are charged per query that
 * returns a result, not per address — the only cost of asking for 10 is
 * getting 10.
 */
export const HUNTER_SAFE_LIMIT = 10;

export interface HunterDomainSearchRequest {
  domain: string;
  limit?: number;
  offset?: number;
  /** `personal` drops `info@`-style role addresses at the API, not after. */
  type?: "personal" | "generic";
  /** Comma-joined by the caller: `junior`, `senior`, `executive`. */
  seniority?: string;
  /** `executive`, `it`, `management`, `sales`, `marketing`, … */
  department?: string;
}

export interface HunterDiscoverRequest {
  /** Natural language, e.g. "B2B SaaS companies building tools for SMBs". */
  query?: string;
  /** Hunter's own brackets: "1-10", "11-50", "51-200", … */
  headcount?: readonly string[];
  /** ISO 3166-1 alpha-2, e.g. "IN". */
  countries?: readonly string[];
  industries?: readonly string[];
  keywords?: readonly string[];
  /**
   * Hunter's own taxonomy: "privately held", "public company", "educational",
   * "educational institution", "government agency", "non profit",
   * "partnership", "self employed", "self owned", "sole proprietorship".
   */
  companyTypes?: readonly string[];
  excludeCompanyTypes?: readonly string[];
  /** Companies with open roles. Directly relevant when the ask is for work. */
  hiring?: boolean;
  /**
   * Premium-only on Hunter's side, so the free plan silently gets the default
   * page of 100. Sent when given rather than withheld, because a plan upgrade
   * should start working without a code change.
   */
  limit?: number;
  offset?: number;
}

export interface HunterClientOptions {
  apiKey: string;
  http?: HttpClient;
  /**
   * Largest `limit` to send on `domain-search`. Defaults to
   * {@link HUNTER_SAFE_LIMIT}; raise it on a paid plan.
   */
  maxPerCall?: number;
}

export interface HunterClient {
  domainSearch(
    request: HunterDomainSearchRequest,
    signal?: AbortSignal,
  ): Promise<HunterDomainSearch>;
  verify(email: string, signal?: AbortSignal): Promise<HunterVerification>;
  account(signal?: AbortSignal): Promise<HunterAccount>;
  /** Free on every plan — see the note on `discover` above. */
  discover(
    request: HunterDiscoverRequest,
    signal?: AbortSignal,
  ): Promise<readonly HunterDiscoveredCompany[]>;
}

/** Turns Hunter's failures into a sentence an operator can act on. */
export function describeHunterError(error: unknown): string {
  if (!(error instanceof HttpError)) {
    return error instanceof Error ? error.message : String(error);
  }

  const body = error.context.body ? ` Hunter said: ${error.context.body}` : "";
  switch (error.context.status) {
    case 401:
      return `Hunter rejected the API key. Check HUNTER_API_KEY against hunter.io → API keys.${body}`;
    case 403:
      return `Hunter accepted the key but refused the request — usually a plan that does not include this endpoint.${body}`;
    case 422:
      return `Hunter rejected the parameters — most often a domain it cannot parse.${body}`;
    case 429:
      return `Hunter's credits are used up, or requests are arriving too fast. The allowance resets on the account's reset date.${body}`;
    default:
      return `${error.message}${body}`;
  }
}

export function createHunterClient(options: HunterClientOptions): HunterClient {
  const http =
    options.http ??
    createHttpClient({
      baseUrl: BASE_URL,
      headers: { accept: "application/json" },
      timeoutMs: 30_000,
      // Hunter's verifier does live SMTP work and is genuinely slow on a cold
      // domain; the gap keeps a batch from stacking against its rate limit.
      minIntervalMs: 250,
      retry: { attempts: 3, baseDelayMs: 1_000, maxDelayMs: 15_000 },
    });

  /*
   * Hunter authenticates with a query parameter, not a header.
   *
   * That is not this codebase's preference — `clients/llm/gemini.ts` explains
   * why a key in a URL is worse — but it is the documented and universally
   * supported form for every v2 endpoint, and a header that works on some
   * endpoints while silently 401ing on others is not worth the neatness.
   */
  /**
   * The largest `limit` this key's plan accepts, learned from a rejection.
   * `null` until Hunter has told us, which it only does by refusing once.
   */
  let planLimit: number | null = Math.min(
    options.maxPerCall ?? HUNTER_SAFE_LIMIT,
    HUNTER_MAX_LIMIT,
  );

  /** Reads "limited to N email addresses" out of a `pagination_error`. */
  function planLimitFrom(error: unknown): number | null {
    if (!(error instanceof HttpError) || error.context.status !== 400) return null;
    const body = error.context.body ?? "";
    if (!body.includes("pagination_error")) return null;
    const match = /limited to (\d+) email/.exec(body);
    if (!match?.[1]) return null;
    const parsed = Number(match[1]);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  }

  return {
    async domainSearch(request, signal): Promise<HunterDomainSearch> {
      const call = async (limit: number): Promise<HunterDomainSearch> => {
        const payload = await http.request({
          path: "domain-search",
          schema: domainSearchSchema,
          ...(signal ? { signal } : {}),
          query: {
            api_key: options.apiKey,
            domain: request.domain,
            limit,
            offset: request.offset,
            type: request.type,
            seniority: request.seniority,
            department: request.department,
          },
        });
        return payload.data;
      };

      const asked = Math.min(
        request.limit ?? HUNTER_SAFE_LIMIT,
        planLimit ?? HUNTER_MAX_LIMIT,
      );

      try {
        return await call(asked);
      } catch (error) {
        /*
         * `limit` has a documented maximum of 100, but the real ceiling is per
         * plan and the free one is 10 — asking for more is a 400, not a
         * clamp. Hunter says exactly what it will allow:
         *
         *   {"errors":[{"id":"pagination_error","code":400,"details":
         *    "The search results are limited to 10 email addresses on your
         *     current plan."}]}
         *
         * so the ceiling is read from that sentence and remembered, rather
         * than hard-coded to whichever plan the author happened to have.
         *
         * This is a safety net, not the normal path: the rejected call is
         * itself billed, so {@link HUNTER_SAFE_LIMIT} exists to make sure it
         * never happens twice on the same key. Reaching here means someone
         * raised `maxPerCall` above what their plan allows.
         */
        const ceiling = planLimitFrom(error);
        if (ceiling === null || ceiling >= asked) throw error;
        planLimit = ceiling;
        return await call(ceiling);
      }
    },

    async verify(email, signal): Promise<HunterVerification> {
      const payload = await http.request({
        path: "email-verifier",
        schema: verifierSchema,
        // The SMTP probe can sit for a while against a slow mail server.
        timeoutMs: 45_000,
        ...(signal ? { signal } : {}),
        query: { api_key: options.apiKey, email },
      });
      return payload.data;
    },

    async discover(request, signal): Promise<readonly HunterDiscoveredCompany[]> {
      /*
       * The one POST here, and the one call that takes a JSON body rather than
       * query parameters. Every filter is omitted when absent: Hunter treats an
       * empty `include` array as "match nothing", so sending `{include: []}`
       * for a filter the operator did not set returns zero companies instead
       * of ignoring the filter.
       */
      const body: Record<string, unknown> = {};
      if (request.query) body.query = request.query;
      if (request.headcount?.length) body.headcount = [...request.headcount];
      if (request.countries?.length) {
        body.headquarters_location = {
          include: request.countries.map((country) => ({ country })),
        };
      }
      if (request.industries?.length) {
        body.industry = { include: [...request.industries] };
      }
      if (request.keywords?.length) {
        body.keywords = { include: [...request.keywords], match: "any" };
      }
      if (request.companyTypes?.length || request.excludeCompanyTypes?.length) {
        body.company_type = {
          ...(request.companyTypes?.length ? { include: [...request.companyTypes] } : {}),
          ...(request.excludeCompanyTypes?.length
            ? { exclude: [...request.excludeCompanyTypes] }
            : {}),
        };
      }
      if (request.hiring !== undefined) body.job_openings = { hiring: request.hiring };
      if (request.limit !== undefined) body.limit = request.limit;
      if (request.offset !== undefined) body.offset = request.offset;

      const payload = await http.request({
        path: "discover",
        method: "POST",
        schema: discoverSchema,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
        query: { api_key: options.apiKey },
      });
      return payload.data;
    },

    async account(signal): Promise<HunterAccount> {
      const payload = await http.request({
        path: "account",
        schema: accountSchema,
        ...(signal ? { signal } : {}),
        query: { api_key: options.apiKey },
      });
      return payload.data;
    },
  };
}
