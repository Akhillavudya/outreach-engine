import { z } from "zod";

import { serverEnv } from "@/env";

import { createHttpClient, HttpError } from "./http";

/**
 * Nominatim geocoding — turns "Koramangala, Bengaluru" into a bounding box for
 * the Overpass query to search inside.
 *
 * `docs/FREE_TIER.md` chose OpenStreetMap over Google Places because Places
 * requires a billing account even inside its free quota. The cost of that
 * choice is this file's constraints, which come from Nominatim's usage policy
 * rather than from us:
 *
 *  - **At most one request per second.** Enforced by `minIntervalMs` below.
 *  - **An identifying User-Agent with a real contact.** `OSM_CONTACT_EMAIL` is
 *    not decoration — requests without it are liable to be blocked, which is
 *    why {@link geocodeArea} refuses to run rather than sending an anonymous
 *    request that would degrade the endpoint for everyone.
 */

const placeSchema = z.object({
  display_name: z.string(),
  lat: z.string(),
  lon: z.string(),
  /** `[south, north, west, east]` as strings. Nominatim's own ordering. */
  boundingbox: z.tuple([z.string(), z.string(), z.string(), z.string()]),
});

const searchResponseSchema = z.array(placeSchema);

export interface GeocodedArea {
  displayName: string;
  latitude: number;
  longitude: number;
  /** Overpass `bbox` ordering: south, west, north, east. */
  boundingBox: readonly [number, number, number, number];
}

export class GeocodingUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GeocodingUnavailableError";
  }
}

function userAgent(contact: string): string {
  return `OutreachEngine/0.1 (+${contact})`;
}

/** Whether the OSM adapters may run at all. */
export function osmContactConfigured(): boolean {
  return Boolean(serverEnv().OSM_CONTACT_EMAIL);
}

/**
 * Resolves a free-text place to a bounding box.
 *
 * @throws {GeocodingUnavailableError} When `OSM_CONTACT_EMAIL` is unset. This
 *   is a configuration fault, not a lookup failure, and the two must not be
 *   reported the same way.
 */
export async function geocodeArea(
  area: string,
  signal?: AbortSignal,
): Promise<GeocodedArea | null> {
  const env = serverEnv();
  const contact = env.OSM_CONTACT_EMAIL;
  if (!contact) {
    throw new GeocodingUnavailableError(
      "Set OSM_CONTACT_EMAIL before using local-business search. OpenStreetMap's usage policy requires a contact address in the User-Agent of every request.",
    );
  }

  const client = createHttpClient({
    baseUrl: env.NOMINATIM_URL,
    headers: { "User-Agent": userAgent(contact), Accept: "application/json" },
    timeoutMs: 15_000,
    // The policy is one request per second; 1100ms leaves room for clock skew.
    minIntervalMs: 1_100,
    retry: { attempts: 2 },
  });

  const results = await client.request({
    path: "/search",
    query: { q: area, format: "jsonv2", limit: 1, addressdetails: 0 },
    schema: searchResponseSchema,
    signal,
  });

  const place = results[0];
  if (!place) return null;

  // Destructured from the tuple rather than `.map(Number)`, which widens to
  // `number[]` and loses the guarantee that all four are present.
  const [southText, northText, westText, eastText] = place.boundingbox;
  const south = Number(southText);
  const north = Number(northText);
  const west = Number(westText);
  const east = Number(eastText);

  if ([south, north, west, east].some((value) => !Number.isFinite(value))) {
    throw new HttpError(
      `Nominatim returned an unparseable bounding box for “${area}”.`,
      "invalid_response",
      { url: env.NOMINATIM_URL, attempts: 1 },
    );
  }

  return {
    displayName: place.display_name,
    latitude: Number(place.lat),
    longitude: Number(place.lon),
    boundingBox: [south, west, north, east] as const,
  };
}
