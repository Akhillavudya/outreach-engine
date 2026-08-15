/**
 * The business types worth prospecting, and the phrases that find them.
 *
 * Three levels, because each one answers a different question:
 *
 *  - **Family** — what the operator is in the mood to sell to today. Picked in
 *    the UI, never stored.
 *  - **Category** — what a prospect *is*, and what the board groups by. Stored
 *    on the row as `category`.
 *  - **Term** — what gets typed into a search engine. Stored on the row as
 *    `searchTerm`, so the group header can say which phrasings actually worked.
 *
 * The middle level exists because the other two are both wrong on their own.
 * Grouping by family gives three headings and a list of four hundred mixed
 * businesses underneath one of them, which is the pile this board exists to
 * break up. Grouping by term gives seventy headings per city, most holding two
 * rows, and "cabinet refinishers" and "interior painters" want the same message
 * anyway. Sixteen groups is a morning's work laid out in one screen.
 *
 * ## Why several terms per category
 *
 * A search engine matches phrases, not concepts. "House cleaning" and "maid
 * service" describe one business and return substantially different result
 * sets, because the accounts themselves chose different words. Running both and
 * merging on the handle — which `saveProspects` already does — is how a category
 * gets covered rather than sampled.
 *
 * ## Why these three families
 *
 * All three sell a service with a high enough ticket that one closed job pays
 * for a website, and all three are dominated by owner-operators who market on
 * Instagram and often have no site at all. That last part is the pitch, and it
 * is why `webStatus` is the column the board sorts on.
 */

export interface SearchCategory {
  /** Stable, stored nowhere — used only to address a category from the UI. */
  id: string;
  /** What the board's group header says, and what lands in `category`. */
  label: string;
  /** The phrases searched, one run each per locality. */
  terms: readonly string[];
}

export interface CategoryFamily {
  id: string;
  label: string;
  /** One line on why this family is worth a night of scraping. */
  blurb: string;
  categories: readonly SearchCategory[];
}

export const CATEGORY_FAMILIES: readonly CategoryFamily[] = [
  {
    id: "trades",
    label: "Home improvement & specialty trades",
    blurb:
      "Painters decide fast and one job pays for the site; remodellers run $25k–$100k projects, and many are referral-only with no site at all.",
    categories: [
      {
        id: "painting",
        label: "Painting",
        terms: [
          "interior painters",
          "exterior painters",
          "residential painting company",
          "commercial painting contractor",
          "cabinet refinishing",
        ],
      },
      {
        id: "remodeling",
        label: "Remodeling & general contracting",
        terms: [
          "kitchen remodeling",
          "bathroom remodeling",
          "home renovation contractor",
          "basement finishing",
          "home additions contractor",
          "general contractor",
        ],
      },
      {
        id: "fencing-decks",
        label: "Fencing & decks",
        terms: [
          "fence installation",
          "deck builders",
          "pergola builders",
          "patio cover builders",
        ],
      },
      {
        id: "concrete-masonry",
        label: "Concrete & masonry",
        terms: [
          "concrete driveway contractor",
          "stamped concrete",
          "concrete patio contractor",
          "brickwork masonry",
          "stone masonry contractor",
          "retaining wall builders",
        ],
      },
      {
        id: "tree-service",
        label: "Tree service",
        terms: ["tree removal service", "tree trimming service", "stump grinding"],
      },
      {
        id: "trades-other",
        label: "Flooring, drywall & other trades",
        terms: [
          "flooring installation",
          "tile installation",
          "drywall contractor",
          "insulation contractor",
          "gutter installation",
          "garage door installation",
          "handyman services",
        ],
      },
    ],
  },
  {
    id: "wellness",
    label: "Health & wellness clinics",
    blurb:
      "Med spas and cosmetic dentistry have real budgets, live or die on looking premium, and reward good design rather than waste it.",
    categories: [
      {
        id: "dental",
        label: "Dental",
        terms: [
          "dentist",
          "orthodontist",
          "cosmetic dentistry",
          "pediatric dentist",
          "periodontist",
        ],
      },
      {
        id: "med-aesthetics",
        label: "Medical aesthetics",
        terms: [
          "med spa",
          "botox clinic",
          "dermal filler clinic",
          "laser hair removal",
          "laser skin treatment",
          "cosmetic dermatology",
        ],
      },
      {
        id: "physio",
        label: "Physical therapy & rehab",
        terms: ["physical therapy clinic", "sports rehab clinic", "occupational therapy"],
      },
      {
        id: "chiropractic",
        label: "Chiropractic",
        terms: ["chiropractor"],
      },
      {
        id: "wellness-other",
        label: "Other practices",
        terms: [
          "optometrist",
          "podiatrist",
          "veterinary clinic",
          "counseling practice",
          "IV therapy clinic",
        ],
      },
    ],
  },
  {
    id: "cleaning",
    label: "Cleaning & maintenance services",
    blurb:
      "Recurring revenue, low marketing sophistication, and the highest share of businesses running entirely off a phone number in a bio.",
    categories: [
      {
        id: "cleaning",
        label: "Cleaning",
        terms: [
          "house cleaning service",
          "commercial office cleaning",
          "carpet cleaning",
          "window cleaning",
          "pressure washing",
          "post construction cleaning",
        ],
      },
      {
        id: "landscaping",
        label: "Landscaping & lawn care",
        terms: [
          "lawn care service",
          "landscaping company",
          "landscape design",
          "irrigation installation",
          "snow removal service",
        ],
      },
      {
        id: "pest-control",
        label: "Pest control",
        terms: ["pest control", "termite control", "wildlife removal"],
      },
      {
        id: "pool-service",
        label: "Pool service",
        terms: ["pool cleaning service", "pool maintenance", "pool repair"],
      },
      {
        id: "maintenance-other",
        label: "Other recurring services",
        terms: ["HVAC maintenance", "junk removal", "gutter cleaning"],
      },
    ],
  },
];

/** Every category, flattened, with the family it belongs to. */
export const ALL_CATEGORIES: readonly (SearchCategory & { familyId: string })[] =
  CATEGORY_FAMILIES.flatMap((family) =>
    family.categories.map((category) => ({ ...category, familyId: family.id })),
  );

const BY_ID = new Map(ALL_CATEGORIES.map((category) => [category.id, category]));

export function findCategory(id: string): (SearchCategory & { familyId: string }) | null {
  return BY_ID.get(id) ?? null;
}

/**
 * The categories named by a set of ids, in taxonomy order.
 *
 * Order is taken from the taxonomy rather than from the caller's array so that
 * a batch always runs a family together — which matters when a batch is stopped
 * half way, because what got done is then a whole family rather than a scatter.
 * Unknown ids are dropped rather than throwing: they come from a form, and an
 * id that disappeared in a deploy should cost the operator one category, not
 * the whole batch.
 */
export function categoriesFor(ids: readonly string[]): (SearchCategory & { familyId: string })[] {
  const wanted = new Set(ids);
  return ALL_CATEGORIES.filter((category) => wanted.has(category.id));
}

/** How many searches a selection implies, before localities multiply it. */
export function termCount(ids: readonly string[]): number {
  return categoriesFor(ids).reduce((sum, category) => sum + category.terms.length, 0);
}
