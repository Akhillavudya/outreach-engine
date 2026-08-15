import { categoriesFor } from "./taxonomy";

/**
 * Turning "these categories, this city" into a list of searches.
 *
 * Pure, and deliberately so: the plan is the part of an eight-hour batch that
 * has to be right, and it is the only part that can be checked in a millisecond.
 * Everything here is arithmetic and ordering over the taxonomy — no database, no
 * queue, no browser.
 */

export interface BatchPlanInput {
  /** The city, which becomes every prospect's `place` and the board's tab. */
  city: string;
  /** Taxonomy category ids. */
  categoryIds: readonly string[];
  /** Parts of the city to search separately. Empty means the city as a whole. */
  localities: readonly string[];
}

export interface PlannedRun {
  /** Ascending, and the order the searches run in. */
  position: number;
  /** The board's group — "Painting". */
  category: string;
  /** The phrase searched — "cabinet refinishing". */
  searchTerm: string;
  /** The part of town, or null for a city-wide search. */
  locality: string | null;
  /** The city. Always the city, never the locality — see the schema comment. */
  place: string;
}

/**
 * The searches a selection implies, in the order they should be run.
 *
 * ## The ordering, and why it is not the obvious one
 *
 * Nested category → term → locality, so an entire category is finished across
 * the whole city before the next one starts.
 *
 * The obvious alternative is locality-major: everything in Downtown, then
 * everything in Venice. It reads better and it is worse, because of what a batch
 * looks like when it is stopped half way — which is the normal case, not the
 * exceptional one. Category-major leaves the operator with *every painter in the
 * city*: one list, one message, a morning's work. Locality-major leaves them
 * with four neighbourhoods' worth of sixteen different trades, which is the
 * mixed pile the board exists to break up.
 *
 * ## The rotation
 *
 * Within a term, the locality list is rotated by the term's index. It costs one
 * modulo and it means consecutive searches differ in both halves of the query
 * rather than walking an alphabetical list of neighbourhoods with the same
 * phrase bolted on — which is what enumeration looks like to a search engine.
 * The pacing gap between searches is the real defence; this is free.
 */
export function planRuns(input: BatchPlanInput): PlannedRun[] {
  const localities = input.localities.filter((name) => name.trim().length > 0);
  const runs: PlannedRun[] = [];
  let position = 0;
  let termIndex = 0;

  for (const category of categoriesFor(input.categoryIds)) {
    for (const term of category.terms) {
      if (localities.length === 0) {
        runs.push({
          position: position++,
          category: category.label,
          searchTerm: term,
          locality: null,
          place: input.city,
        });
      } else {
        const offset = termIndex % localities.length;
        for (let i = 0; i < localities.length; i += 1) {
          const locality = localities[(i + offset) % localities.length];
          if (!locality) continue;
          runs.push({
            position: position++,
            category: category.label,
            searchTerm: term,
            locality,
            place: input.city,
          });
        }
      }
      termIndex += 1;
    }
  }

  return runs;
}

/**
 * The hard ceiling on one sweep.
 *
 * Not a technical limit — the tick would drive ten thousand runs as happily as
 * one thousand. It is a limit on how much of the operator's own machine one
 * button press may commit: every search is a real browser page load, and a sweep
 * beyond this is more than a week of nights. Splitting it in two costs nothing
 * and means the first half's results arrive a week sooner.
 */
export const MAX_BATCH_RUNS = 4_000;

/**
 * Where a single search is pointed.
 *
 * "Venice, Los Angeles" rather than "Venice", because half the neighbourhood
 * names in the world are ambiguous and a search for "pest control Venice" is a
 * search in Italy. The city is what disambiguates it, and it is already on the
 * row.
 */
export function placeQueryFor(locality: string | null, city: string): string {
  const part = locality?.trim();
  if (!part) return city;
  if (part.toLowerCase() === city.trim().toLowerCase()) return city;
  return `${part}, ${city}`;
}

/* -------------------------------------------------------------------------
 * Pacing, and what it costs
 * ---------------------------------------------------------------------- */

/**
 * The gap between one search finishing and the next starting.
 *
 * Jittered rather than fixed, and the jitter is the point: a request exactly
 * every thirty seconds for eight hours is a signature no human browsing
 * produces. The absolute numbers matter less than the variance.
 *
 * This is the single knob that trades a night's throughput against the odds of
 * being challenged, and it is set toward caution — a batch that finishes in
 * fourteen hours is worth more than one that gets blocked at 3am and finishes
 * nothing.
 */
export const BATCH_GAP_MIN_MS = 20_000;
export const BATCH_GAP_MAX_MS = 45_000;

/** How long to wait after this instant before starting the next search. */
export function nextGapMs(): number {
  return BATCH_GAP_MIN_MS + Math.random() * (BATCH_GAP_MAX_MS - BATCH_GAP_MIN_MS);
}

/**
 * How long after a self-imposed block the batch may try again.
 *
 * Twenty minutes. Short enough that an overnight batch recovers from a passing
 * challenge on its own, long enough that it is not hammering an engine that has
 * just said no. A batch that trips the breaker a second time is paused for the
 * operator rather than retried again.
 */
export const BATCH_BLOCK_COOLDOWN_MS = 20 * 60_000;

/** Consecutive challenged searches before the batch stops trying. */
export const BATCH_BLOCK_LIMIT = 5;

/**
 * Roughly how long one search takes, start to finish: a browser launch, then one
 * page load and one deliberate pause per result page.
 *
 * `PAGE_PAUSE_MS` mirrors `DEFAULT_PACE` in `src/worker/instagram/scrape.ts` and
 * is restated rather than imported — that module pulls in Playwright, and this
 * one is read by a React Server Component. Four seconds plus jitter, measured
 * the same way the scraper spends it.
 */
const BROWSER_LAUNCH_MS = 4_000;
const PAGE_LOAD_MS = 6_000;
const PAGE_PAUSE_MS = 4_750;

/**
 * The batch's estimated wall-clock duration, in milliseconds.
 *
 * Shown before the operator commits to it, because "720 searches" means nothing
 * and "about fourteen hours" means "start this before bed". It is deliberately
 * not optimistic: an estimate that undersells is how someone ends up with a
 * laptop mid-scrape in a meeting.
 */
export function estimateMs(runCount: number, pages: number): number {
  const perRun = BROWSER_LAUNCH_MS + pages * (PAGE_LOAD_MS + PAGE_PAUSE_MS);
  const averageGap = (BATCH_GAP_MIN_MS + BATCH_GAP_MAX_MS) / 2;
  // One fewer gap than searches: nothing waits before the first one.
  return runCount * perRun + Math.max(0, runCount - 1) * averageGap;
}

/** "about 14 hours", "about 40 minutes" — for the estimate line. */
export function formatDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `about ${Math.max(1, minutes)} minutes`;
  const hours = ms / 3_600_000;
  if (hours < 10) {
    const rounded = Math.round(hours * 2) / 2;
    return `about ${rounded % 1 === 0 ? rounded : rounded.toFixed(1)} hours`;
  }
  return `about ${Math.round(hours)} hours`;
}
