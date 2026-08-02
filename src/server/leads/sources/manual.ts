import { z } from "zod";

import type { LeadSource, RawLead, SourceAvailability } from "./types";

/**
 * Single-lead capture — `PLAN.md` §3.1: "The operator is browsing LinkedIn
 * themselves, sees a good fit, and saves them in one paste. Human-in-the-loop,
 * no automation."
 *
 * This adapter is what makes §3.1's ban on LinkedIn automation workable rather
 * than merely restrictive. The operator does the browsing a scraper would have
 * done, in their own signed-in browser, under LinkedIn's terms — and the system
 * takes the result. The profile URL is stored and never fetched.
 *
 * `notes` is the field §6 singles out: "If the operator wants profile context,
 * they paste it into the lead's notes field — that's the human-in-the-loop
 * boundary." Phase 4's `researchBrief` reads it; nothing retrieves it.
 */

export const manualLeadSchema = z
  .object({
    firstName: z.string().trim().max(120).optional(),
    lastName: z.string().trim().max(120).optional(),
    title: z.string().trim().max(200).optional(),
    // Not `z.email()`: `normaliseRawLead` produces the operator-facing message
    // for a bad address, and two different validators disagreeing about what
    // counts as valid is how a row passes the form and fails the import.
    email: z.string().trim().max(254).optional(),
    phone: z.string().trim().max(40).optional(),
    linkedinUrl: z.string().trim().max(500).optional(),
    companyName: z.string().trim().max(200).optional(),
    companyWebsite: z.string().trim().max(500).optional(),
    companyIndustry: z.string().trim().max(120).optional(),
    city: z.string().trim().max(120).optional(),
    country: z.string().trim().max(120).optional(),
    /** §6's human-in-the-loop channel for profile context. */
    notes: z.string().trim().max(10_000).optional(),
    tags: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  })
  .strict();

export type ManualLeadInput = z.infer<typeof manualLeadSchema>;

export const manualSearchParamsSchema = z.object({
  lead: manualLeadSchema,
  limit: z.number().int().positive().default(1),
});

export type ManualSearchParams = z.infer<typeof manualSearchParamsSchema>;

/** Shapes the form's flat fields into the nested {@link RawLead}. */
export function manualToRawLead(input: ManualLeadInput): RawLead {
  return {
    firstName: input.firstName ?? null,
    lastName: input.lastName ?? null,
    title: input.title ?? null,
    email: input.email ?? null,
    phone: input.phone ?? null,
    linkedinUrl: input.linkedinUrl ?? null,
    city: input.city ?? null,
    country: input.country ?? null,
    notes: input.notes ?? null,
    tags: input.tags ?? null,
    company:
      (input.companyName ?? input.companyWebsite ?? input.companyIndustry)
        ? {
            name: input.companyName ?? null,
            website: input.companyWebsite ?? null,
            industry: input.companyIndustry ?? null,
          }
        : null,
    sourceDetail: "added by hand",
  };
}

export const manualSource: LeadSource<ManualSearchParams> = {
  id: "manual",
  name: "Add by hand",
  description:
    "Capture one prospect you found yourself. Paste their LinkedIn URL and any context into notes — nothing is fetched on your behalf.",
  // The operator saw this person and chose them. `legitimate_interest` is the
  // same basis as CSV: a deliberate B2B approach to a named individual whose
  // role makes the message relevant.
  consentBasis: "legitimate_interest",
  paramsSchema: manualSearchParamsSchema,

  availability(): SourceAvailability {
    return { configured: true };
  },

  async *search(params: ManualSearchParams): AsyncIterable<RawLead> {
    yield manualToRawLead(params.lead);
  },
};
