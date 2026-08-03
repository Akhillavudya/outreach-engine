import { z } from "zod";

/**
 * The lead grid's query state — `PLAN.md` §8 Phase 3: "server-side pagination,
 * sorting, and filtering via URL state".
 *
 * This module is deliberately free of database and React imports. The same
 * value has to survive three round trips:
 *
 *   URL  →  server query  →  saved view (jsonb)  →  URL
 *
 * so it needs one definition that all three agree on. Putting the shape in the
 * query builder would make the URL parser its own second opinion, and the two
 * would drift the first time a filter was added.
 *
 * The URL is the source of truth at runtime, not component state: a filtered
 * grid has to survive a reload, a back button, and being pasted into a message,
 * and none of those work if the filters live in `useState`.
 */

/** Mirrors the `lead_stage` enum. Duplicated rather than imported: this module stays db-free. */
export const LEAD_STAGES = [
  "new",
  "researching",
  "ready",
  "contacted",
  "opened",
  "replied",
  "positive",
  "meeting_scheduled",
  "won",
  "lost",
  "unsubscribed",
  "bounced",
] as const;

export const EMAIL_STATUSES = [
  "unverified",
  "valid",
  "risky",
  "catch_all",
  "invalid",
] as const;

export const LEAD_SOURCES = [
  "csv",
  "manual",
  "places",
  "apollo",
  "pdl",
  "hunter",
] as const;

export type LeadStage = (typeof LEAD_STAGES)[number];
export type EmailStatus = (typeof EMAIL_STATUSES)[number];
export type LeadSource = (typeof LEAD_SOURCES)[number];

/**
 * Columns the grid may sort by.
 *
 * A closed list, not a column name passed through. `sort` arrives from the URL,
 * so an open one would be an ORDER BY the visitor writes — and `name` and
 * `company` are not even columns, they are expressions the query builder owns.
 */
export const SORT_KEYS = [
  "created",
  "updated",
  "name",
  "email",
  "company",
  "stage",
  "score",
  "activity",
] as const;

export type SortKey = (typeof SORT_KEYS)[number];

export const PAGE_SIZES = [25, 50, 100, 200] as const;

/**
 * §7: "the lead table shows 50 rows without scrolling on a laptop." The default
 * page size is therefore the density target, not a round number.
 */
export const DEFAULT_PAGE_SIZE = 50;

const csvList = <T extends string>(values: readonly [T, ...T[]]) =>
  z
    .array(z.enum(values))
    .default([])
    // Order carries no meaning and duplicates change nothing, so both are
    // normalised away. Otherwise `?stage=new,ready` and `?stage=ready,new`
    // would be two different saved views that return identical rows.
    .transform((list) => [...new Set(list)].sort());

export const leadQuerySchema = z.object({
  /** Free text across name, email, title and company. Empty means no search. */
  q: z.string().trim().max(200).default(""),
  stage: csvList(LEAD_STAGES),
  status: csvList(EMAIL_STATUSES),
  source: csvList(LEAD_SOURCES),
  /** Tag ids. A lead matches if it carries *any* of them. */
  tag: z
    .array(z.uuid())
    .default([])
    .transform((list) => [...new Set(list)].sort()),
  /** Leads with no tags at all. Mutually exclusive with `tag` in practice. */
  untagged: z.boolean().default(false),
  /** A user id, or `"none"` for leads nobody owns. */
  owner: z
    .union([z.uuid(), z.literal("none")])
    .nullable()
    .default(null),
  companyId: z.uuid().nullable().default(null),
  /** `true` shows only do-not-contact leads, `false` only contactable ones. */
  dnc: z.boolean().nullable().default(null),
  /** `true` requires an address, `false` requires its absence. */
  hasEmail: z.boolean().nullable().default(null),
  /** Inclusive bounds on `createdAt`, as `YYYY-MM-DD` in UTC. */
  since: z.iso.date().nullable().default(null),
  until: z.iso.date().nullable().default(null),
  sort: z.enum(SORT_KEYS).default("created"),
  dir: z.enum(["asc", "desc"]).default("desc"),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  perPage: z
    .union([z.literal(25), z.literal(50), z.literal(100), z.literal(200)])
    .default(DEFAULT_PAGE_SIZE),
});

export type LeadQuery = z.infer<typeof leadQuerySchema>;

/** A saved view's payload: everything except where the operator had scrolled to. */
export const savedViewQuerySchema = leadQuerySchema.omit({ page: true });

export type SavedViewQuery = z.infer<typeof savedViewQuerySchema>;

export const EMPTY_QUERY: LeadQuery = leadQuerySchema.parse({});

/**
 * URL parameter names.
 *
 * Short and readable, because these end up in a link someone pastes to a
 * colleague. `no-tag` rather than `untagged` for the same reason.
 */
const PARAM = {
  q: "q",
  stage: "stage",
  status: "status",
  source: "source",
  tag: "tag",
  untagged: "no-tag",
  owner: "owner",
  companyId: "company",
  dnc: "dnc",
  hasEmail: "email",
  since: "since",
  until: "until",
  sort: "sort",
  dir: "dir",
  page: "page",
  perPage: "per",
} as const;

/** What a `searchParams` object looks like in both Next and `URLSearchParams`. */
export type RawSearchParams = Record<string, string | string[] | undefined>;

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Accepts both `?tag=a,b` and repeated `?tag=a&tag=b`; the grid emits the first. */
function list(value: string | string[] | undefined): string[] {
  const values = Array.isArray(value) ? value : value === undefined ? [] : [value];
  return values
    .flatMap((entry) => entry.split(","))
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function tristate(value: string | string[] | undefined): boolean | null {
  const raw = first(value);
  if (raw === "1" || raw === "true" || raw === "has" || raw === "yes") return true;
  if (raw === "0" || raw === "false" || raw === "none" || raw === "no") return false;
  return null;
}

/**
 * Reads query state out of a URL.
 *
 * Never throws. A visitor can type anything into the address bar, and the right
 * answer to `?stage=banana` is the unfiltered grid, not a 500 — the operator
 * would have no way to recover from an error page whose cause is in the URL
 * that produced it.
 */
export function parseLeadQuery(params: RawSearchParams): LeadQuery {
  const candidate = {
    q: first(params[PARAM.q]) ?? "",
    stage: list(params[PARAM.stage]).filter((v): v is LeadStage =>
      (LEAD_STAGES as readonly string[]).includes(v),
    ),
    status: list(params[PARAM.status]).filter((v): v is EmailStatus =>
      (EMAIL_STATUSES as readonly string[]).includes(v),
    ),
    source: list(params[PARAM.source]).filter((v): v is LeadSource =>
      (LEAD_SOURCES as readonly string[]).includes(v),
    ),
    tag: list(params[PARAM.tag]),
    untagged: tristate(params[PARAM.untagged]) === true,
    owner: first(params[PARAM.owner]) ?? null,
    companyId: first(params[PARAM.companyId]) ?? null,
    dnc: tristate(params[PARAM.dnc]),
    hasEmail: tristate(params[PARAM.hasEmail]),
    since: first(params[PARAM.since]) ?? null,
    until: first(params[PARAM.until]) ?? null,
    sort: first(params[PARAM.sort]),
    dir: first(params[PARAM.dir]),
    page: first(params[PARAM.page]) ?? 1,
    perPage: Number(first(params[PARAM.perPage]) ?? DEFAULT_PAGE_SIZE),
  };

  const parsed = leadQuerySchema.safeParse(candidate);
  if (parsed.success) return parsed.data;

  // One bad parameter must not discard the good ones — a stale `?per=37` in a
  // bookmark should not also drop the operator's stage filter. Retry without
  // each field the schema rejected.
  const dropped: Record<string, unknown> = { ...candidate };
  for (const issue of parsed.error.issues) {
    const key = issue.path[0];
    if (typeof key === "string") delete dropped[key];
  }
  const retried = leadQuerySchema.safeParse(dropped);
  return retried.success ? retried.data : EMPTY_QUERY;
}

/**
 * Writes query state back into a URL, omitting everything left at its default.
 *
 * The omission matters: an unfiltered grid must have a clean `/leads` URL. A
 * link carrying `?stage=&dir=desc&page=1` looks like a filter is applied when
 * none is, and the operator cannot tell by looking whether they are seeing
 * everything.
 */
export function leadQueryToSearchParams(query: LeadQuery): URLSearchParams {
  const params = new URLSearchParams();
  const set = (key: string, value: string): void => {
    params.set(key, value);
  };

  if (query.q) set(PARAM.q, query.q);
  if (query.stage.length) set(PARAM.stage, query.stage.join(","));
  if (query.status.length) set(PARAM.status, query.status.join(","));
  if (query.source.length) set(PARAM.source, query.source.join(","));
  if (query.tag.length) set(PARAM.tag, query.tag.join(","));
  if (query.untagged) set(PARAM.untagged, "1");
  if (query.owner) set(PARAM.owner, query.owner);
  if (query.companyId) set(PARAM.companyId, query.companyId);
  if (query.dnc !== null) set(PARAM.dnc, query.dnc ? "1" : "0");
  if (query.hasEmail !== null) set(PARAM.hasEmail, query.hasEmail ? "has" : "none");
  if (query.since) set(PARAM.since, query.since);
  if (query.until) set(PARAM.until, query.until);
  if (query.sort !== EMPTY_QUERY.sort) set(PARAM.sort, query.sort);
  if (query.dir !== EMPTY_QUERY.dir) set(PARAM.dir, query.dir);
  if (query.page !== 1) set(PARAM.page, String(query.page));
  if (query.perPage !== DEFAULT_PAGE_SIZE) set(PARAM.perPage, String(query.perPage));

  return params;
}

/** `/leads`, or `/leads?…` when anything is set. Used by links and saved views. */
export function leadQueryToHref(query: LeadQuery, pathname = "/leads"): string {
  const params = leadQueryToSearchParams(query);
  const search = params.toString();
  return search ? `${pathname}?${search}` : pathname;
}

/**
 * Whether any filter is applied — sorting and paging do not count.
 *
 * Drives the "Clear filters" affordance and the empty state's wording: "no
 * leads yet" and "no leads match" need different instructions, and the
 * difference is exactly this predicate.
 */
export function hasActiveFilters(query: LeadQuery): boolean {
  return (
    query.q !== "" ||
    query.stage.length > 0 ||
    query.status.length > 0 ||
    query.source.length > 0 ||
    query.tag.length > 0 ||
    query.untagged ||
    query.owner !== null ||
    query.companyId !== null ||
    query.dnc !== null ||
    query.hasEmail !== null ||
    query.since !== null ||
    query.until !== null
  );
}

/** How many filters are on, for the "3 filters" badge on narrow screens. */
export function activeFilterCount(query: LeadQuery): number {
  return [
    query.q !== "",
    query.stage.length > 0,
    query.status.length > 0,
    query.source.length > 0,
    query.tag.length > 0,
    query.untagged,
    query.owner !== null,
    query.companyId !== null,
    query.dnc !== null,
    query.hasEmail !== null,
    query.since !== null || query.until !== null,
  ].filter(Boolean).length;
}

/**
 * Compares two queries ignoring pagination, so the views bar can highlight the
 * view the operator is currently looking at.
 *
 * Sort order is part of the comparison: "newest first" and "highest score
 * first" over the same filters are different views, and a saved view that
 * silently re-sorts itself would be worse than no highlight at all.
 */
export function sameLeadQuery(a: LeadQuery, b: LeadQuery): boolean {
  const strip = ({ page: _page, ...rest }: LeadQuery): SavedViewQuery => rest;
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
}

/** Drops pagination for storage in a saved view. */
export function toSavedViewQuery(query: LeadQuery): SavedViewQuery {
  const { page: _page, ...rest } = query;
  return rest;
}

/** Rehydrates a stored view, tolerating one written by an older schema. */
export function fromSavedViewQuery(stored: unknown): LeadQuery {
  const parsed = leadQuerySchema.safeParse({ ...(stored as object), page: 1 });
  return parsed.success ? parsed.data : EMPTY_QUERY;
}
