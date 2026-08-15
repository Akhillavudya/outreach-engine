import {
  LOCALITY_PLACE_TYPES,
  queryLocalities,
  type LocalityPlaceType,
  type OverpassElement,
} from "@/server/clients/overpass";
import { geocodeArea, GeocodingUnavailableError } from "@/server/clients/nominatim";

/**
 * The parts of a city, so one search can become forty.
 *
 * ## Why localities at all
 *
 * A search for "house cleaning Los Angeles" returns the same thirty accounts
 * however many pages are walked — the engine has decided which businesses
 * represent that phrase and there is no deeper. The businesses it leaves out are
 * not less real, they are less globally prominent, and they are exactly the ones
 * worth a DM: a two-van operation in Reseda that ranks nowhere for the city
 * ranks fine for its own neighbourhood. Splitting one query into forty is the
 * only lever that turns a few hundred prospects into a few thousand, and it is
 * the reason this file exists.
 *
 * ## Why OpenStreetMap
 *
 * The alternative was asking the operator to type the list. That works once and
 * then becomes the reason they never prospect a second city — nobody knows the
 * forty neighbourhoods of a town they have never visited. OSM knows, it is free,
 * and `docs/FREE_TIER.md` already chose it over Google Places for exactly this
 * kind of lookup.
 *
 * The cost is that OSM's idea of a "place" is looser than a prospector's, which
 * is what {@link rankLocalities} is for.
 */

export interface Locality {
  /** "Santa Monica", "Silver Lake". Searched verbatim. */
  name: string;
  /** The OSM `place` tag, kept so the UI can say what kind of thing this is. */
  kind: LocalityPlaceType;
}

/**
 * How useful each kind of place is to a prospecting run, best first.
 *
 * Derived from {@link LOCALITY_PLACE_TYPES} rather than restated, so a place
 * type added to the query cannot silently sort last here.
 */
const KIND_RANK = new Map<string, number>(
  LOCALITY_PLACE_TYPES.map((kind, index) => [kind, index]),
);

/**
 * Names that are administrative rather than colloquial.
 *
 * A business writes "Venice" in its bio. It does not write "Council District 11"
 * or "Census Tract 2117", and searching those returns government pages. OSM
 * carries both kinds under the same tags, so they are separated here by the one
 * thing that distinguishes them: an administrative name describes its own
 * bureaucracy, and says so in the name.
 */
const ADMINISTRATIVE =
  /\b(?:district|ward|zone|sector|census|tract|precinct|constituency|subdivision|block)\s*(?:no\.?\s*)?\d|^(?:zone|sector|block|ward)\b|\bcouncil\b/i;

/** A name with no letters in it is a number someone tagged as a place. */
const HAS_LETTERS = /\p{L}/u;

/**
 * Cleans, de-duplicates and orders what Overpass returned.
 *
 * Pure, and tested as such — every judgement about which OSM names are worth
 * searching lives here rather than in the query, because the query is a network
 * call and these rules are the part that gets revised.
 *
 * The city's own name is dropped for the same reason `mineArea` subtracts it:
 * "house cleaning Los Angeles, Los Angeles" is the un-split search this feature
 * exists to replace, and it would run seventy times.
 */
export function rankLocalities(
  elements: readonly OverpassElement[],
  city: string,
): Locality[] {
  const cityName = city.trim().toLowerCase();
  // A city is often given as "Los Angeles, California"; the part before the
  // comma is what its suburbs would collide with.
  const cityHead = (cityName.split(",")[0] ?? cityName).trim();

  const seen = new Map<string, Locality>();

  for (const element of elements) {
    const name = element.tags?.["name"]?.trim();
    const kind = element.tags?.["place"]?.trim();
    if (!name || !kind) continue;
    if (!KIND_RANK.has(kind)) continue;

    if (!HAS_LETTERS.test(name)) continue;
    if (ADMINISTRATIVE.test(name)) continue;
    // Long enough to be a description rather than a place, or too short to
    // disambiguate anything in a search box.
    if (name.length < 3 || name.length > 40) continue;

    const key = name.toLowerCase();
    if (key === cityName || key === cityHead) continue;

    // OSM frequently carries the same neighbourhood as both a `suburb` node and
    // a `neighbourhood` node. Keep whichever kind ranks better; the name is
    // what gets searched either way.
    const existing = seen.get(key);
    const rank = KIND_RANK.get(kind) ?? Number.MAX_SAFE_INTEGER;
    const existingRank = existing
      ? (KIND_RANK.get(existing.kind) ?? Number.MAX_SAFE_INTEGER)
      : Number.MAX_SAFE_INTEGER;
    if (existing && existingRank <= rank) continue;

    seen.set(key, { name, kind: kind as LocalityPlaceType });
  }

  return [...seen.values()].sort((a, b) => {
    const byKind =
      (KIND_RANK.get(a.kind) ?? 0) - (KIND_RANK.get(b.kind) ?? 0);
    if (byKind !== 0) return byKind;
    return a.name.localeCompare(b.name);
  });
}

export class LocalityLookupError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LocalityLookupError";
  }
}

/**
 * Every named part of a city, ready to be ticked in the UI.
 *
 * Two network calls, both rate-limited by their clients: Nominatim to turn the
 * typed city into a bounding box, Overpass to list what is inside it. Failures
 * are translated into {@link LocalityLookupError} with something the operator
 * can act on, because the two realistic ones — an unset `OSM_CONTACT_EMAIL` and
 * a city name that geocodes to nothing — have completely different fixes and
 * neither is obvious from a stack trace.
 */
export async function findLocalities(
  city: string,
  signal?: AbortSignal,
): Promise<Locality[]> {
  let area;
  try {
    area = await geocodeArea(city, signal);
  } catch (cause) {
    if (cause instanceof GeocodingUnavailableError) {
      throw new LocalityLookupError(cause.message);
    }
    throw cause;
  }

  if (!area) {
    throw new LocalityLookupError(
      `OpenStreetMap has no place called “${city}”. Try the city on its own, or add the state or country — “Austin, Texas” rather than “Austin”.`,
    );
  }

  try {
    const elements = await queryLocalities(area.boundingBox, undefined, signal);
    return rankLocalities(elements, city);
  } catch (cause) {
    // Overpass is a free, shared, unfunded service and a large city's bounding
    // box is a real query against it. Measured from this machine: eight seconds
    // warm, half a minute cold. The retry genuinely works, because the attempt
    // that timed out is what warmed the cache — so say that rather than
    // reporting a generic failure the operator would read as "broken".
    throw new LocalityLookupError(
      `OpenStreetMap did not answer in time for “${city}”. It caches what it was too slow to give, so pressing the button again is usually quick.`,
      { cause },
    );
  }
}
