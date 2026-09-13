import type { z } from "zod";

import type { TenantInsert } from "@/server/db/tenancy";

/**
 * The pluggable lead-sourcing contract — `PLAN.md` §3.1.
 *
 * §3.1 is emphatic about what this interface exists to prevent: "Do not build a
 * LinkedIn scraper, headless-browser automation, or anything that logs into
 * LinkedIn programmatically." Every adapter below either reads a file the
 * operator supplied, takes a form the operator filled in, or calls a provider
 * with a public API and terms that permit it. `linkedinUrl` is carried as a
 * plain string on every path; nothing in this codebase dereferences it.
 *
 * The shape is also the seam §3.1 asks for — "design the interface so a hosted
 * provider can be swapped in later without touching anything downstream of
 * `RawLead`". Everything after {@link RawLead} (normalisation, dedupe,
 * suppression, verification, persistence) is adapter-agnostic.
 */

/**
 * Enum unions taken from the schema rather than restated.
 *
 * The tables themselves are not importable outside `src/server/db/` (an ESLint
 * rule enforces that), but the tenancy layer's inferred insert types are — so
 * these stay in step with the migrations automatically. A value added to
 * `lead_source` in Postgres widens this union on the next typecheck.
 */
export type LeadInsert = TenantInsert<"leads">;
export type LeadSourceId = NonNullable<LeadInsert["source"]>;
export type ConsentBasis = NonNullable<LeadInsert["consentBasis"]>;
export type EmailStatus = NonNullable<LeadInsert["emailStatus"]>;

/** Company fields an adapter can supply. Everything is optional by nature. */
export interface RawCompany {
  name?: string | null;
  domain?: string | null;
  website?: string | null;
  industry?: string | null;
  sizeBucket?: string | null;
  city?: string | null;
  country?: string | null;
  /**
   * The three below carry §6's "concrete facts about this specific business".
   * `industry` and `sizeBucket` above do not — every export has them for every
   * row, so a personalisation built on them is a mail merge. See
   * `DECISIONS.md` D18.
   */
  description?: string | null;
  keywords?: readonly string[] | null;
  /** The raw cell. `normaliseRawLead` decides whether it is a year. */
  foundedYear?: string | null;
  /**
   * What the company is hiring for, and its stage. Both are specific facts in
   * §6's sense and both arrive only because a human went and looked — no
   * provider export carries them, which is exactly why they are worth a column.
   */
  hiringSignal?: string | null;
  fundingStage?: string | null;
}

/**
 * One prospect as an adapter found them — unnormalised, unvalidated, untrusted.
 *
 * Deliberately all-optional and all-string: a CSV cell, an Overpass tag and an
 * Apollo field are equally likely to be blank, mistyped, or wrapped in
 * whitespace. Turning this into something insertable is
 * `normaliseRawLead`'s job, and it reports rather than guesses.
 */
export interface RawLead {
  firstName?: string | null;
  lastName?: string | null;
  /** Used only when `firstName`/`lastName` are absent; split on the way in. */
  fullName?: string | null;
  title?: string | null;
  /** The prospect's own one-line self-description, where the export has one. */
  headline?: string | null;
  email?: string | null;
  phone?: string | null;
  /** §3.1: stored, never fetched. */
  linkedinUrl?: string | null;
  company?: RawCompany | null;
  city?: string | null;
  country?: string | null;
  timezone?: string | null;
  notes?: string | null;
  /** Tag names; created on demand at import. */
  tags?: readonly string[] | null;
  /**
   * Which file, row, query or provider record produced this — §3.2's "if you
   * cannot say where a contact came from, you cannot defend the send."
   */
  sourceDetail?: string | null;
  /** Untouched provider payload, kept on `companies.raw` for re-parsing later. */
  raw?: unknown;
}

/** Ambient context every search runs under. */
export interface SourceContext {
  workspaceId: string;
  /** Cancels in-flight provider calls when the operator navigates away. */
  signal?: AbortSignal;
}

/** Fields every adapter understands. Adapters refine this with their own schema. */
export interface SearchParams {
  /** Hard ceiling on results. Adapters must honour it — the caller is paying. */
  limit: number;
}

/**
 * Why an adapter cannot run right now, in words the operator can act on.
 *
 * A missing API key is a configuration fact, not an exception: the UI lists
 * every adapter and greys out the ones that are not ready, which needs a
 * value, not a throw.
 */
export interface SourceAvailability {
  configured: boolean;
  /** Present when `configured` is false. E.g. "Set HUNTER_API_KEY to enable." */
  reason?: string;
}

/**
 * A source of prospects.
 *
 * @typeParam P Adapter-specific search parameters, validated by
 *   {@link LeadSource.paramsSchema} before {@link LeadSource.search} sees them
 *   (§0 rule 8: all external input parsed with Zod before business logic).
 */
export interface LeadSource<P extends SearchParams = SearchParams> {
  readonly id: LeadSourceId;
  readonly name: string;
  /** One line explaining what this adapter does, shown in the picker. */
  readonly description: string;
  /**
   * §3.2 requires this on every lead row. It is a property of the *source*, not
   * of the individual record: a name scraped from a public business listing has
   * a different lawful basis than one the prospect typed into a form, and the
   * adapter is the only thing that knows which happened.
   */
  readonly consentBasis: ConsentBasis;
  readonly paramsSchema: z.ZodType<P>;
  availability(): SourceAvailability;
  /**
   * Yields prospects lazily so a provider that pages can be consumed without
   * materialising every result, and so a cancelled import stops issuing calls.
   */
  search(params: P, ctx: SourceContext): AsyncIterable<RawLead>;
}
