import { z } from "zod";

import {
  createHunterClient,
  HUNTER_MAX_LIMIT,
  type HunterClient,
  type HunterDomainSearch,
  type HunterFoundEmail,
} from "@/server/clients/hunter";
import { serverEnv } from "@/env";

import type { LeadSource, RawLead, SourceAvailability, SourceContext } from "./types";

/**
 * Hunter as a {@link LeadSource} — `PLAN.md` §3.1: "Email discovery +
 * verification from a company domain."
 *
 * The input is a list of domains, not a set of filters, and that is the whole
 * character of this adapter. It cannot answer "find me founders in Bangalore";
 * it answers "here are twelve companies I already care about — who works there
 * and how do I reach them". In practice the domains come from a funding
 * announcement, a job board, or Apollo.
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

export const hunterSearchParamsSchema = z.object({
  /** Company domains. `"https://acme.com/about"` is reduced to `acme.com`. */
  domains: z.array(z.string().trim().min(1)).min(1).max(100),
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
  /** Total across every domain, not per domain. */
  limit: z.number().int().positive().max(1_000),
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

      for (const raw of params.domains) {
        if (yielded >= params.limit) return;
        if (ctx.signal?.aborted) return;

        const domain = toDomain(raw);
        // Skipped rather than thrown: one unusable entry in a list of forty
        // must not cost the other thirty-nine their search credits.
        if (!domain) continue;

        const result = await hunter.domainSearch(
          {
            domain,
            limit: Math.min(params.limit - yielded, HUNTER_MAX_LIMIT),
            ...(params.includeGeneric ? {} : { type: "personal" as const }),
            ...(params.seniority ? { seniority: params.seniority.join(",") } : {}),
            ...(params.department ? { department: params.department.join(",") } : {}),
          },
          ctx.signal,
        );

        for (const found of result.emails ?? []) {
          if (yielded >= params.limit) return;
          if (!found.value) continue;
          if (
            typeof found.confidence === "number" &&
            found.confidence < params.minConfidence
          ) {
            continue;
          }

          yielded += 1;
          yield hunterToRawLead(found, result);
        }
      }
    },
  };
}

export const hunterSource = createHunterSource();
