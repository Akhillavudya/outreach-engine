import { csvSource } from "./csv";
import { manualSource } from "./manual";
import type { LeadSource, LeadSourceId, SearchParams } from "./types";

/**
 * The installed lead sources — `PLAN.md` §3.1.
 *
 * Adding an adapter is one entry here plus one file. Nothing else in the
 * codebase enumerates sources, so a new one appears in the picker, in the
 * `sourceDetail` provenance and in the consent-basis handling without any of
 * those being edited.
 *
 * Absent by design:
 *
 *  - `apollo`, `pdl`, `hunter` — §3.1 lists them and the `lead_source` enum
 *    carries them, but none has a free tier worth building against
 *    (`docs/FREE_TIER.md`). Their slot in the enum is a promise the schema
 *    keeps; a stub adapter that always reports "not configured" would be
 *    indistinguishable from a real one that is misconfigured, which is worse
 *    than being honestly missing.
 *  - Anything that reads LinkedIn. §3.1 forbids it, and the `manual` adapter is
 *    the sanctioned path.
 *  - `places`. It searched OpenStreetMap for local businesses by category and
 *    city — dental clinics in Shillong, gyms in Guwahati — which was the right
 *    question when this system sold websites to those businesses. It cannot
 *    find a founder, and an adapter that answers a question nobody here asks is
 *    worse than no adapter: it sits in the picker inviting an import that
 *    produces the wrong audience. Removed with the pivot, along with its
 *    Overpass and Nominatim clients.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see below
type AnySource = LeadSource<any>;
/*
 * `LeadSource<P>` is invariant in `P` because `P` appears in both
 * `paramsSchema` (output position) and `search` (input position), so
 * `LeadSource<CsvSearchParams>` is not assignable to
 * `LeadSource<SearchParams>` and a heterogeneous registry cannot be typed
 * without a wildcard. The escape is contained: `sources` below is the only
 * value of this type, every public accessor returns a concrete adapter, and
 * callers reach a source through `getSource`, which re-narrows.
 */

const sources = {
  csv: csvSource,
  manual: manualSource,
} as const satisfies Partial<Record<LeadSourceId, AnySource>>;

export type InstalledSourceId = keyof typeof sources;

export const installedSourceIds = Object.keys(sources) as InstalledSourceId[];

export function getSource<K extends InstalledSourceId>(id: K): (typeof sources)[K] {
  return sources[id];
}

export function isInstalledSourceId(value: string): value is InstalledSourceId {
  return value in sources;
}

export interface SourceSummary {
  id: InstalledSourceId;
  name: string;
  description: string;
  consentBasis: string;
  configured: boolean;
  reason?: string;
}

/** What the source picker renders. Availability is a value, never a throw. */
export function listSources(): SourceSummary[] {
  return installedSourceIds.map((id) => {
    const source: AnySource = sources[id];
    const availability = source.availability();
    return {
      id,
      name: source.name,
      description: source.description,
      consentBasis: source.consentBasis,
      configured: availability.configured,
      ...(availability.reason === undefined ? {} : { reason: availability.reason }),
    };
  });
}

/**
 * Parses untrusted parameters against the adapter's own schema.
 *
 * §0 rule 8: external input is parsed with Zod before it touches business
 * logic. Routing that through the registry means a caller cannot skip it by
 * calling `search` directly with a shape the adapter never agreed to.
 */
export function parseSearchParams<K extends InstalledSourceId>(
  id: K,
  input: unknown,
): SearchParams {
  const source: AnySource = sources[id];
  return source.paramsSchema.parse(input) as SearchParams;
}
