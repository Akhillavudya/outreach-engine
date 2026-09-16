import { apolloSource } from "./apollo";
import { csvSource } from "./csv";
import { hunterSource } from "./hunter";
import { manualSource } from "./manual";
import type {
  LeadSource,
  LeadSourceId,
  RawLead,
  SearchParams,
  SourceContext,
} from "./types";

/**
 * The installed lead sources — `PLAN.md` §3.1.
 *
 * Adding an adapter is one entry here plus one file. Nothing else in the
 * codebase enumerates sources, so a new one appears in the picker, in the
 * `sourceDetail` provenance and in the consent-basis handling without any of
 * those being edited.
 *
 * `apollo` and `hunter` were absent here until the operator bought keys for
 * them. The argument for leaving them out was about money, never about design
 * — "no free tier worth building against" (`docs/FREE_TIER.md`) — and it
 * stopped applying the moment there was a key. Everything downstream of
 * `RawLead` took them without a change, which is what §3.1's seam was for.
 * Both still report themselves unconfigured rather than throwing when the key
 * is absent, so a missing key greys the adapter out instead of breaking the
 * picker.
 *
 * Absent by design:
 *
 *  - `pdl` — §3.1 lists it and the `lead_source` enum carries it, but nothing
 *    here needs a third people-data provider. The slot in the enum is a promise
 *    the schema keeps.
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
  apollo: apolloSource,
  hunter: hunterSource,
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

/** A validated search, ready to run. */
export interface PreparedSearch {
  /** What the adapter actually agreed to, after defaults were applied. */
  params: SearchParams;
  run(ctx: SourceContext): AsyncIterable<RawLead>;
}

/**
 * Validates parameters and binds them to their adapter.
 *
 * This exists so that a generic caller — the import runner, which is handed a
 * source id at runtime — never has to hold a `LeadSource<SearchParams>`, which
 * is not a type any concrete adapter satisfies (see the invariance note above).
 * The parse and the call happen on the same `AnySource` value here, where the
 * wildcard is already contained, rather than forcing a cast on every caller.
 */
export function prepareSearch<K extends InstalledSourceId>(
  id: K,
  input: unknown,
): PreparedSearch {
  const source: AnySource = sources[id];
  const params = source.paramsSchema.parse(input) as SearchParams;
  return { params, run: (ctx: SourceContext) => source.search(params, ctx) };
}
