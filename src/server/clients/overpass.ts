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
 * The client configuration for the business search.
 *
 * A long budget and one retry, which it can afford: this runs in a job nobody
 * is watching, not in a request an operator is waiting on.
 */
function overpassClient(): ReturnType<typeof createHttpClient> {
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
    timeoutMs: 75_000,
    minIntervalMs: 2_000,
    retry: { attempts: 2, baseDelayMs: 2_000 },
  });
}
