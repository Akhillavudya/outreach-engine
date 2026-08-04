import { z } from "zod";

/**
 * The analytics page's query state — `PLAN.md` §7: "Every metric is filterable
 * by campaign, date range, and segment."
 *
 * Free of database and React imports, for the same reason
 * `src/server/leads/filters.ts` is: the same value has to survive the URL, the
 * server query, and the CSV export link, and a second definition anywhere would
 * eventually disagree with the first. The URL is the source of truth, so a
 * filtered view can be reloaded, bookmarked, and pasted to someone else.
 */

/**
 * Named ranges, in the order the picker shows them.
 *
 * `this-week` is the default because §7's first metric is literally "positive
 * replies **this week**". A dashboard whose default range is "last 30 days"
 * answers a different question from the one the operator opened it to ask.
 */
export const RANGE_PRESETS = [
  "this-week",
  "last-7",
  "last-30",
  "this-month",
  "all",
  "custom",
] as const;

export type RangePreset = (typeof RANGE_PRESETS)[number];

export const RANGE_LABELS: Record<RangePreset, string> = {
  "this-week": "This week",
  "last-7": "Last 7 days",
  "last-30": "Last 30 days",
  "this-month": "This month",
  all: "All time",
  custom: "Custom",
};

export const analyticsWindowSchema = z.object({
  range: z.enum(RANGE_PRESETS).default("this-week"),
  /** Inclusive bounds, `YYYY-MM-DD` in UTC. Only read when `range` is `custom`. */
  from: z.iso.date().nullable().default(null),
  to: z.iso.date().nullable().default(null),
  /** One campaign, or every campaign. */
  campaign: z.uuid().nullable().default(null),
  /** The segment: leads carrying *any* of these tags. Matches the grid's rule. */
  tag: z
    .array(z.uuid())
    .default([])
    // Sorted and deduplicated so `?tag=a,b` and `?tag=b,a` are one URL rather
    // than two that produce identical pages.
    .transform((list) => [...new Set(list)].sort()),
});

export type AnalyticsWindow = z.infer<typeof analyticsWindowSchema>;

export const EMPTY_WINDOW: AnalyticsWindow = analyticsWindowSchema.parse({});

/** URL parameter names. Short, because these end up in a pasted link. */
const PARAM = {
  range: "range",
  from: "from",
  to: "to",
  campaign: "campaign",
  tag: "tag",
} as const;

export type RawSearchParams = Record<string, string | string[] | undefined>;

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function list(value: string | string[] | undefined): string[] {
  const values = Array.isArray(value) ? value : value === undefined ? [] : [value];
  return values
    .flatMap((entry) => entry.split(","))
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * Reads the window out of a URL.
 *
 * Never throws. `?range=banana` yields the default week, not an error page —
 * the operator would have no way to recover from a 500 whose cause is the
 * address bar that produced it.
 */
export function parseAnalyticsWindow(params: RawSearchParams): AnalyticsWindow {
  const parsed = analyticsWindowSchema.safeParse({
    range: first(params[PARAM.range]),
    from: first(params[PARAM.from]) ?? null,
    to: first(params[PARAM.to]) ?? null,
    campaign: first(params[PARAM.campaign]) ?? null,
    tag: list(params[PARAM.tag]),
  });

  if (parsed.success) return parsed.data;

  // Salvage what parsed. A bad campaign id should not also discard the range.
  return analyticsWindowSchema.parse({
    range: RANGE_PRESETS.includes(first(params[PARAM.range]) as RangePreset)
      ? first(params[PARAM.range])
      : undefined,
  });
}

/** The window as URL parameters — defaults omitted so links stay readable. */
export function analyticsSearchParams(window: AnalyticsWindow): URLSearchParams {
  const search = new URLSearchParams();
  if (window.range !== EMPTY_WINDOW.range) search.set(PARAM.range, window.range);
  if (window.range === "custom") {
    if (window.from) search.set(PARAM.from, window.from);
    if (window.to) search.set(PARAM.to, window.to);
  }
  if (window.campaign) search.set(PARAM.campaign, window.campaign);
  if (window.tag.length > 0) search.set(PARAM.tag, window.tag.join(","));
  return search;
}

/** `YYYY-MM-DD` for an instant, in UTC. */
export function toDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

function addDays(at: Date, days: number): Date {
  return new Date(at.getTime() + days * 24 * 60 * 60 * 1_000);
}

/**
 * Monday of the UTC week containing `at`.
 *
 * Monday rather than Sunday because Postgres `date_trunc('week', …)` is
 * Monday-based, and the materialised view's `cohort_week` column is computed
 * with it. Two different week boundaries in one product would put "this week"
 * on the page and a different "this week" in the cohort table.
 */
export function weekStart(at: Date): Date {
  const day = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
  // getUTCDay(): 0 = Sunday. Sunday belongs to the week that began six days ago.
  const offset = (day.getUTCDay() + 6) % 7;
  return addDays(day, -offset);
}

/**
 * A resolved range.
 *
 * Both a day pair and an instant pair, because the two halves of the analytics
 * layer need different ones: the materialised view stores `sent_day` as a
 * `date`, while live counts filter `timestamptz` columns. Resolving once here
 * is what keeps them describing the same days.
 */
export interface ResolvedRange {
  /** Inclusive first day, `YYYY-MM-DD` UTC. Null means "since the beginning". */
  since: string | null;
  /** Inclusive last day. Null means "up to now". */
  until: string | null;
  sinceAt: Date | null;
  /** End of `until`, inclusive: a 23:40 send on the last day is inside it. */
  untilAt: Date | null;
  label: string;
}

export function resolveRange(window: AnalyticsWindow, now: Date): ResolvedRange {
  const today = toDay(now);

  const bounds = ((): { since: string | null; until: string | null } => {
    switch (window.range) {
      case "this-week":
        return { since: toDay(weekStart(now)), until: today };
      case "last-7":
        // Six days back plus today: seven days on the page, as labelled.
        return { since: toDay(addDays(now, -6)), until: today };
      case "last-30":
        return { since: toDay(addDays(now, -29)), until: today };
      case "this-month":
        return {
          since: toDay(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))),
          until: today,
        };
      case "all":
        return { since: null, until: null };
      case "custom": {
        // A range entered backwards is a typo, not an empty result set. Sorting
        // the pair returns what the operator meant instead of a blank page.
        const pair = [window.from, window.to].filter((v): v is string => v !== null);
        pair.sort();
        return {
          since: pair.length === 2 ? pair[0]! : (window.from ?? null),
          until: pair.length === 2 ? pair[1]! : (window.to ?? null),
        };
      }
    }
  })();

  return {
    ...bounds,
    sinceAt: bounds.since ? new Date(`${bounds.since}T00:00:00.000Z`) : null,
    untilAt: bounds.until ? new Date(`${bounds.until}T23:59:59.999Z`) : null,
    label:
      window.range === "custom"
        ? bounds.since && bounds.until
          ? `${bounds.since} to ${bounds.until}`
          : (bounds.since ?? bounds.until ?? "All time")
        : RANGE_LABELS[window.range],
  };
}
