import { z } from "zod";

/**
 * The searches that find Instagram business accounts, and where to run them.
 *
 * ## Why DuckDuckGo is the default and Google is not
 *
 * Google was the obvious choice and it does not work. Measured from this
 * machine, `google.com/search` returns `/sorry/index` — a hard CAPTCHA — for an
 * automated browser in every configuration tried: bundled Chromium, real Chrome
 * with a persistent profile, and real Chrome with `navigator.webdriver`
 * suppressed. The block survives a genuine browser fingerprint, which puts it
 * at the IP layer, where no amount of client-side realism reaches it.
 *
 * DuckDuckGo's HTML endpoint answers the same query without a challenge, and
 * returns *better* data. Both engines are surfacing the same underlying string
 * — Instagram's own `<meta name="description">` — but Google reflows it into a
 * snippet and rounds the follower count ("460+ followers"), while DuckDuckGo
 * reproduces it verbatim:
 *
 *   `467 Followers, 278 Following, 944 Posts - California Well Done Cleaning
 *    (@californiacleaningservices) on Instagram: "300+ Reviews 5 Rated…"`
 *
 * Exact count, display name, handle and bio, in one predictable string.
 *
 * Google is kept as an option because the block is an IP-level fact that may
 * not be true from another network, and on the day it lifts Google indexes more
 * Instagram accounts than DuckDuckGo does.
 *
 * ## Why it still needs a browser
 *
 * `html.duckduckgo.com` answers a plain HTTP POST with `202` and an anomaly
 * page — it serves real results only to something that looks like a browser. So
 * Playwright stays, and with it the reason this is a local script rather than a
 * worker job.
 */

export const ENGINES = {
  ddg: {
    label: "DuckDuckGo",
    /**
     * The HTML endpoint, not `duckduckgo.com`. It renders every result server
     * side into plain markup with no infinite scroll, which is why one `goto`
     * per page is enough and no scrolling loop is needed.
     */
    url(query: string, page: number, _region: string): string {
      const params = new URLSearchParams({ q: query, kl: "us-en" });
      // 30 results a page, and the offset is 1-based after the first.
      if (page > 1) {
        params.set("s", String((page - 1) * RESULTS_PER_PAGE.ddg));
        params.set("dc", String((page - 1) * RESULTS_PER_PAGE.ddg + 1));
      }
      return `https://html.duckduckgo.com/html/?${params.toString()}`;
    },
    /** Containers to try, most specific first, when walking up from a link. */
    containers: ["div.result", "div.web-result", "div.links_main", "li"],
  },
  google: {
    label: "Google",
    url(query: string, page: number, region: string): string {
      const params = new URLSearchParams({ q: query, hl: "en", gl: region });
      if (page > 1) params.set("start", String((page - 1) * RESULTS_PER_PAGE.google));
      return `https://www.google.com/search?${params.toString()}`;
    },
    containers: ["div.MjjYud", "div.tF2Cxc", "div.g", "div[data-hveid]", "li"],
  },
} as const;

export type Engine = keyof typeof ENGINES;

export const engineSchema = z.enum(Object.keys(ENGINES) as [Engine, ...Engine[]]);

/** Observed page sizes. Used to compute offsets, not to request a size. */
export const RESULTS_PER_PAGE: Record<Engine, number> = { ddg: 30, google: 10 };

/**
 * The two query phrasings, and the default is the one that is *proven* rather
 * than the one that looks tidier.
 *
 *   `cleaning services California instagram page`   ← default
 *   `site:instagram.com cleaning services California`
 *
 * The `site:` operator is the obvious choice and the worse one: it returns
 * mostly individual posts and reels rather than profiles. The plain-language
 * phrasing is what surfaces profile pages, whose meta description carries the
 * follower count and the bio. Both are offered because `site:` is still the
 * better tool for finding one specific business.
 */
export const QUERY_STYLES = {
  natural: {
    label: "Natural phrasing",
    build: (category: string, place: string) => `${category} ${place} instagram page`,
  },
  site: {
    label: "site:instagram.com",
    build: (category: string, place: string) =>
      `site:instagram.com ${category} ${place}`,
  },
} as const;

export type QueryStyle = keyof typeof QUERY_STYLES;

export const queryStyleSchema = z.enum(
  Object.keys(QUERY_STYLES) as [QueryStyle, ...QueryStyle[]],
);

/**
 * How deep the pagination is allowed to go.
 *
 * Past this an engine stops returning new accounts and starts padding with
 * loosely related results, so the way to find more prospects is another city or
 * another category, not another page.
 */
export const MAX_PAGES = 10;

export const searchParamsSchema = z.object({
  /** "cleaning services", "dentists", "salons". */
  category: z.string().trim().min(2).max(120),
  /** "California", "Austin, TX", "Greater London". */
  place: z.string().trim().min(2).max(120),
  engine: engineSchema.default("ddg"),
  style: queryStyleSchema.default("natural"),
  pages: z.number().int().positive().max(MAX_PAGES).default(3),
  /**
   * Country edition, used by the Google path. Keeps results in the market being
   * sold to rather than the one the laptop is sitting in — the screenshotted
   * search ran from India and Google footnoted it "Results are personalised …
   * Telangana", which is exactly the bias this removes.
   */
  region: z.string().trim().length(2).toLowerCase().default("us"),
});

export type InstagramSearchParams = z.infer<typeof searchParamsSchema>;

export function buildQuery(params: InstagramSearchParams): string {
  return QUERY_STYLES[params.style]
    .build(params.category, params.place)
    .replace(/\s+/g, " ")
    .trim();
}

/** The URL for one page of results on the selected engine. */
export function buildSearchUrl(params: InstagramSearchParams, page: number): string {
  return ENGINES[params.engine].url(buildQuery(params), page, params.region);
}

/** The container selectors the scraper walks up to from an Instagram link. */
export function containersFor(engine: Engine): readonly string[] {
  return ENGINES[engine].containers;
}

/**
 * The provenance string stored on every prospect.
 *
 * §3.2's rule applied to this channel: the engine, the exact query and the
 * exact result page, so "where did this handle come from?" has an answer that
 * can be pasted back into a search box and checked.
 */
export function sourceQueryFor(params: InstagramSearchParams, page: number): string {
  return `${ENGINES[params.engine].label} "${buildQuery(params)}" (page ${page})`;
}
