import { z } from "zod";

import {
  businessCategorySchema,
  queryBusinesses,
  BUSINESS_CATEGORIES,
  OVERPASS_MAX_RESULTS,
  type OverpassElement,
} from "@/server/clients/overpass";
import { geocodeArea, osmContactConfigured } from "@/server/clients/nominatim";

import type { LeadSource, RawLead, SourceAvailability } from "./types";

/**
 * Local-business prospecting — `PLAN.md` §3.1's `places` adapter, implemented
 * against OpenStreetMap rather than Google Places (`docs/FREE_TIER.md`: Places
 * requires a billing account even inside its free quota).
 *
 * §3.1 lists "name, category, rating, review count, phone, area" as the fields
 * this adapter yields. OSM has name, category, phone and area; it has no
 * ratings and no review counts, and this adapter therefore returns none. That
 * gap is load-bearing for §6, which fails a generation to `confidence: "low"`
 * when the research brief holds fewer than two concrete facts — an OSM-sourced
 * café with only a name and a category *should* land in manual review rather
 * than receive a message pretending to know something about it.
 *
 * Consent basis is `public_listing`: these businesses published their contact
 * details on a public map, which is a different and weaker basis than a
 * deliberately assembled B2B list, and §3.2 wants that distinction recorded
 * rather than flattened.
 */

export const placesSearchParamsSchema = z.object({
  /** Free-text area, geocoded by Nominatim. E.g. "Indiranagar, Bengaluru". */
  area: z.string().trim().min(2).max(200),
  category: businessCategorySchema,
  limit: z.number().int().positive().max(OVERPASS_MAX_RESULTS).default(50),
});

export type PlacesSearchParams = z.infer<typeof placesSearchParamsSchema>;

/** OSM records contact details under two conventions; both are current. */
function tag(tags: Record<string, string> | undefined, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = tags?.[key]?.trim();
    if (value) return value;
  }
  return null;
}

/**
 * Maps one OSM element to a prospect.
 *
 * A business, not a person: OSM has no concept of an employee, so `firstName`
 * and `lastName` are always absent and the lead is identified by its company
 * plus whatever contact detail the listing carries. Rows with neither an email
 * nor a website are still yielded — `normaliseRawLead` decides whether they
 * identify anyone, and it is not this adapter's place to pre-empt that.
 */
export function elementToRawLead(
  element: OverpassElement,
  category: PlacesSearchParams["category"],
  area: string,
): RawLead | null {
  const tags = element.tags;
  const name = tag(tags, "name", "operator", "brand");
  if (!name) return null;

  const website = tag(tags, "website", "contact:website", "url");
  const email = tag(tags, "email", "contact:email");
  const phone = tag(tags, "phone", "contact:phone", "contact:mobile");

  return {
    email,
    phone,
    city: tag(tags, "addr:city", "addr:town", "addr:village"),
    country: tag(tags, "addr:country"),
    company: {
      name,
      website,
      industry: BUSINESS_CATEGORIES[category].label,
      city: tag(tags, "addr:city", "addr:town", "addr:village"),
      country: tag(tags, "addr:country"),
    },
    sourceDetail: `openstreetmap ${element.type}/${element.id} — ${BUSINESS_CATEGORIES[category].label} in ${area}`,
    // Kept verbatim on `companies.raw` so a later enrichment can re-read tags
    // this mapping ignores (opening hours, cuisine, accessibility) without
    // re-querying Overpass.
    raw: { osm: { type: element.type, id: element.id, tags: tags ?? {} } },
  };
}

export const placesSource: LeadSource<PlacesSearchParams> = {
  id: "places",
  name: "Local businesses (OpenStreetMap)",
  description:
    "Find businesses by category and area. No ratings or review counts — OpenStreetMap does not carry them.",
  consentBasis: "public_listing",
  paramsSchema: placesSearchParamsSchema,

  availability(): SourceAvailability {
    if (!osmContactConfigured()) {
      return {
        configured: false,
        reason:
          "Set OSM_CONTACT_EMAIL. OpenStreetMap's usage policy requires a contact address in every request.",
      };
    }
    return { configured: true };
  },

  async *search(params, ctx): AsyncIterable<RawLead> {
    const area = await geocodeArea(params.area, ctx.signal);
    if (!area) return;

    const elements = await queryBusinesses(
      params.category,
      area.boundingBox,
      params.limit,
      ctx.signal,
    );

    let yielded = 0;
    for (const element of elements) {
      if (yielded >= params.limit) return;
      const lead = elementToRawLead(element, params.category, area.displayName);
      if (!lead) continue;
      yielded += 1;
      yield lead;
    }
  },
};
