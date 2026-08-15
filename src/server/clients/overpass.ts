import { z } from "zod";

import { serverEnv } from "@/env";

import { createHttpClient } from "./http";
import type { GeocodedArea } from "./nominatim";

/**
 * Overpass — queries OpenStreetMap for businesses inside a bounding box.
 *
 * The free stand-in for Google Places (`docs/FREE_TIER.md`). OSM has excellent
 * coverage of business *names*, *categories* and *addresses*, and effectively
 * none of Places' ratings and review counts — `PLAN.md` §3.1 lists those as
 * Places fields, and on this adapter they are simply absent. Phase 4's
 * personalisation service must treat them as missing context rather than
 * fabricate them, which §6 already requires of it.
 *
 * The public endpoint is shared infrastructure with no SLA. This client
 * therefore requests conservatively: a server-side timeout in the query itself,
 * a client-side timeout above it, one request at a time, and a hard result cap.
 */

const elementSchema = z.object({
  type: z.enum(["node", "way", "relation"]),
  id: z.number(),
  lat: z.number().optional(),
  lon: z.number().optional(),
  center: z.object({ lat: z.number(), lon: z.number() }).optional(),
  tags: z.record(z.string(), z.string()).optional(),
});

const responseSchema = z.object({
  elements: z.array(elementSchema),
});

export type OverpassElement = z.infer<typeof elementSchema>;

/**
 * The OSM tag filters offered in the UI.
 *
 * A curated list rather than free-text tag entry: Overpass's query language is
 * powerful enough to write an accidental continent-wide scan, and the operator
 * is picking a prospect segment, not writing OQL.
 */
export const BUSINESS_CATEGORIES = {
  restaurant: { label: "Restaurants", filter: '["amenity"="restaurant"]' },
  cafe: { label: "Cafés", filter: '["amenity"="cafe"]' },
  hotel: { label: "Hotels", filter: '["tourism"="hotel"]' },
  gym: { label: "Gyms & fitness", filter: '["leisure"="fitness_centre"]' },
  dentist: { label: "Dentists", filter: '["amenity"="dentist"]' },
  clinic: { label: "Clinics", filter: '["amenity"="clinic"]' },
  pharmacy: { label: "Pharmacies", filter: '["amenity"="pharmacy"]' },
  hairdresser: { label: "Salons & hairdressers", filter: '["shop"="hairdresser"]' },
  beauty: { label: "Beauty & spa", filter: '["shop"="beauty"]' },
  car_repair: { label: "Car repair", filter: '["shop"="car_repair"]' },
  estate_agent: { label: "Estate agents", filter: '["office"="estate_agent"]' },
  lawyer: { label: "Law firms", filter: '["office"="lawyer"]' },
  accountant: { label: "Accountants", filter: '["office"="accountant"]' },
  company_office: { label: "Company offices", filter: '["office"="company"]' },
  it_office: { label: "IT & software offices", filter: '["office"="it"]' },
  coworking: { label: "Coworking spaces", filter: '["amenity"="coworking_space"]' },
} as const;

export type BusinessCategory = keyof typeof BUSINESS_CATEGORIES;

export const businessCategorySchema = z.enum(
  Object.keys(BUSINESS_CATEGORIES) as [BusinessCategory, ...BusinessCategory[]],
);

/** Hard ceiling regardless of what the caller asks for. */
export const OVERPASS_MAX_RESULTS = 500;

/**
 * Builds the OQL for one category inside one bounding box.
 *
 * `out center tags` returns a representative point for ways and relations
 * (a building outline has no single lat/lon) plus the tag bag, and nothing
 * else — geometry would multiply the response size for data this adapter never
 * reads.
 */
export function buildQuery(
  category: BusinessCategory,
  boundingBox: GeocodedArea["boundingBox"],
  limit: number,
): string {
  const filter = BUSINESS_CATEGORIES[category].filter;
  const bbox = boundingBox.join(",");
  const capped = Math.min(limit, OVERPASS_MAX_RESULTS);

  return [
    "[out:json][timeout:60];",
    "(",
    `  node${filter}(${bbox});`,
    `  way${filter}(${bbox});`,
    `  relation${filter}(${bbox});`,
    ");",
    `out center tags ${capped};`,
  ].join("\n");
}

/**
 * The OSM `place` values that name a part of a city.
 *
 * Ordered coarse to fine, and the order is load-bearing — it is what
 * {@link buildLocalityQuery}'s caller sorts by, so a search covers boroughs
 * before it covers individual estates. `city` and `town` are included because
 * OSM's boundaries do not respect the operator's: greater Los Angeles contains
 * dozens of tagged `city` nodes, and Santa Monica is exactly the kind of place a
 * prospecting run wants to cover separately.
 *
 * `hamlet` and `isolated_dwelling` are deliberately absent. A hamlet has no
 * Instagram businesses in it, and including them would bury the useful names
 * under hundreds that return nothing.
 */
export const LOCALITY_PLACE_TYPES = [
  "borough",
  "city_district",
  "suburb",
  "town",
  "quarter",
  "neighbourhood",
  "village",
] as const;

export type LocalityPlaceType = (typeof LOCALITY_PLACE_TYPES)[number];

/** How many locality nodes a single lookup may return. */
export const OVERPASS_MAX_LOCALITIES = 300;

/**
 * The locality lookup's time budget, which is much tighter than the business
 * search's.
 *
 * Someone is watching this one. It runs in a Server Action while an operator
 * stares at a "Looking…" button, and a serverless function has an execution
 * limit that a 75-second query would sail past — so the failure would be an
 * opaque platform timeout rather than a message anyone can act on.
 *
 * Measured against Los Angeles from this machine: 8s warm, 33s on a cold
 * Overpass cache. Thirty seconds covers the warm case comfortably and turns the
 * cold one into an honest "try again, it will be quick this time", which is
 * true — Overpass caches the answer it was too slow to give.
 */
const LOCALITY_TIMEOUT_MS = 30_000;
const LOCALITY_SERVER_TIMEOUT_S = 25;

/**
 * Builds the OQL that lists the named parts of a city.
 *
 * Nodes only. A suburb is tagged as a node in the overwhelming majority of
 * cases, and admitting ways and relations would double the response for a
 * handful of extra names while pulling in administrative boundaries whose names
 * are things like "City of Los Angeles Council District 11" — which is not a
 * phrase anyone puts in an Instagram bio, and therefore not one worth searching.
 */
export function buildLocalityQuery(
  boundingBox: GeocodedArea["boundingBox"],
  limit: number,
): string {
  const bbox = boundingBox.join(",");
  const capped = Math.min(limit, OVERPASS_MAX_LOCALITIES);
  const values = LOCALITY_PLACE_TYPES.join("|");

  return [
    `[out:json][timeout:${LOCALITY_SERVER_TIMEOUT_S}];`,
    `node["place"~"^(${values})$"]["name"](${bbox});`,
    `out tags ${capped};`,
  ].join("\n");
}

/**
 * The named parts of a city, as OpenStreetMap has them.
 *
 * Returns raw elements rather than strings because the caller needs the `place`
 * tag to rank them — see `src/server/instagram/localities.ts`, which is the only
 * consumer and where all the judgement about *which* names are worth searching
 * lives. This function's job stops at "here is what OSM says is inside that box".
 */
export async function queryLocalities(
  boundingBox: GeocodedArea["boundingBox"],
  limit: number = OVERPASS_MAX_LOCALITIES,
  signal?: AbortSignal,
): Promise<OverpassElement[]> {
  const response = await overpassClient({
    timeoutMs: LOCALITY_TIMEOUT_MS,
    // No retry. A second attempt at a query the server was already too slow to
    // answer spends another half minute of the operator's attention to reach the
    // same place, and by then the message they need is "try again", not another
    // spinner.
    attempts: 1,
  }).request({
    path: serverEnv().OVERPASS_URL,
    method: "POST",
    body: new URLSearchParams({
      data: buildLocalityQuery(boundingBox, limit),
    }).toString(),
    schema: responseSchema,
    signal,
  });

  return response.elements;
}

export async function queryBusinesses(
  category: BusinessCategory,
  boundingBox: GeocodedArea["boundingBox"],
  limit: number,
  signal?: AbortSignal,
): Promise<OverpassElement[]> {
  const env = serverEnv();

  const client = overpassClient();

  const response = await client.request({
    path: env.OVERPASS_URL,
    method: "POST",
    body: new URLSearchParams({
      data: buildQuery(category, boundingBox, limit),
    }).toString(),
    schema: responseSchema,
    signal,
  });

  return response.elements;
}

/**
 * The shared client configuration for both queries above.
 *
 * The defaults are the business search's: a long budget for a job nobody is
 * watching, and one retry. The locality lookup overrides both, because it runs
 * in a request that an operator is waiting on.
 */
function overpassClient(
  options: { timeoutMs?: number; attempts?: number } = {},
): ReturnType<typeof createHttpClient> {
  const env = serverEnv();

  return createHttpClient({
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      // Same courtesy as Nominatim; Overpass does not mandate it, but an
      // identifiable client is one that gets warned rather than blocked.
      "User-Agent": `OutreachEngine/0.1 (+${env.OSM_CONTACT_EMAIL ?? "unconfigured"})`,
    },
    // Above the query's own server-side timeout, so the server's deadline is the
    // one that fires and we get its error message rather than a bare disconnect.
    timeoutMs: options.timeoutMs ?? 75_000,
    minIntervalMs: 2_000,
    retry: { attempts: options.attempts ?? 2, baseDelayMs: 2_000 },
  });
}
