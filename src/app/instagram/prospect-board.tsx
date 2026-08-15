"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  useCallback,
  useId,
  useState,
  useSyncExternalStore,
  useTransition,
} from "react";

import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import {
  checkWebsitesAction,
  deleteProspectAction,
  draftDmAction,
  markSentAction,
  setArchivedAction,
  setNotesAction,
  setStatusAction,
} from "@/server/instagram/actions";
import {
  INSTAGRAM_STATUSES,
  INSTAGRAM_WEB_STATUSES,
  type InstagramStatus,
  type InstagramWebStatus,
} from "@/server/instagram/repository";

/**
 * The prospect board — a city, its categories, and one row per business.
 *
 * The shape is lifted from the Lead Generator's cockpit, which arrived at it by
 * being used: a thousand prospects in one flat list is not a morning's work, and
 * the two axes that make it one are *where* and *what*. A tab picks the town, a
 * group picks the trade, and everything on screen is then the same kind of
 * business in the same place — which is what makes one message serve fifty rows
 * with only a name changed.
 *
 * ## Why a table and not the cards this replaced
 *
 * Density. The card layout showed perhaps four prospects on a screen and was
 * pleasant for reading one; this page is not for reading one. The nine columns
 * here are the nine facts that decide whether to bother — and the two that
 * decide it most often, "can I phone them" and "is their site dead", are the two
 * that no amount of scrolling through cards would have surfaced.
 *
 * ## Where the message went
 *
 * Into the row. Clicking a business expands it in place: bio, draft, notes, and
 * the copy-and-open control. That keeps one page rather than two, and keeps the
 * operator's position in a list of two hundred — which a drawer that slides over
 * the table, or a route that navigates away from it, would both cost.
 */

export interface ProspectView {
  id: string;
  handle: string;
  displayName: string | null;
  bio: string | null;
  followers: number | null;
  websiteUrl: string | null;
  webStatus: InstagramWebStatus;
  webCheckedAt: string | null;
  category: string | null;
  place: string | null;
  area: string | null;
  phone: string | null;
  sourceQuery: string;
  status: InstagramStatus;
  draftBody: string | null;
  sentBody: string | null;
  sentAt: string | null;
  notes: string | null;
  archived: boolean;
  links: { dm: string; profile: string; maps: string; search: string };
}

export interface BoardCategory {
  category: string;
  prospects: number;
  withPhone: number;
  untouched: number;
  /**
   * The search phrases that found these businesses, most productive first.
   *
   * Empty for a group whose rows predate the taxonomy, or that came from a
   * hand-typed search — which is not a gap to paper over. A group with no terms
   * behind it genuinely has nothing to say here.
   */
  terms: string[];
  rows: ProspectView[];
}

/**
 * Search terms listed in a group header before the rest are summarised.
 *
 * Four fits one line at the widths this board is used at. The list is already
 * ordered by how much each term found, so the four shown are the four worth
 * knowing about.
 */
const TERMS_SHOWN = 4;

export interface CityTab {
  place: string;
  prospects: number;
  withPhone: number;
}

const STATUS_LABELS: Record<InstagramStatus, string> = {
  new: "New",
  sent: "Sent",
  skipped: "Skipped",
  replied: "Replied",
  won: "Client",
  dnc: "Do not contact",
};

/**
 * What the WEB column says, and how loudly.
 *
 * The colours are the point of this table. `none` and `dead` are the two states
 * that mean "there is a job here", so they are the two that are allowed to be
 * bright; `live` is deliberately muted, because a business with a working
 * website is the row you skip.
 */
const WEB_LABELS: Record<InstagramWebStatus, string> = {
  unknown: "not checked",
  none: "no site",
  live: "real site",
  dead: "dead site",
  parked: "parked",
};

const WEB_CLASSES: Record<InstagramWebStatus, string> = {
  unknown: "border-border/60 text-muted-foreground",
  none: "border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400",
  live: "border-border/60 text-muted-foreground",
  dead: "border-red-500/40 bg-red-500/10 text-red-600 dark:text-red-400",
  parked: "border-orange-500/40 bg-orange-500/10 text-orange-600 dark:text-orange-400",
};

const DATE_AND_TIME: Intl.DateTimeFormatOptions = {
  dateStyle: "medium",
  timeStyle: "short",
};
const DATE_ONLY: Intl.DateTimeFormatOptions = { dateStyle: "medium" };

/** No external store to watch, so nothing ever calls back. */
const noSubscribe = (): (() => void) => () => undefined;

/**
 * `false` while rendering on the server, `true` once the client has taken over.
 *
 * `useSyncExternalStore`'s third argument is the server snapshot, which is
 * exactly this question and is why it is the right hook rather than a
 * `useState` flipped in an effect — that pattern sets state during an effect,
 * which cascades a second render and which this project's React compiler lint
 * rejects outright.
 */
function useIsHydrated(): boolean {
  return useSyncExternalStore(
    noSubscribe,
    () => true,
    () => false,
  );
}

/**
 * A timestamp in the viewer's own locale and timezone.
 *
 * Returns `null` until the client has hydrated. That is not caution — it is the
 * only correct answer the server has. The server does not know the viewer's
 * timezone or locale, so it renders "15 Aug 2026, 13:10" where the browser
 * renders "15 Aug 2026, 1:10 pm", React finds the two trees disagree, and
 * hydration fails loudly. Rendering nothing until the client can answer makes
 * the two passes agree by construction.
 *
 * The cost is that a timestamp appears a frame late. That is the right trade
 * here: every date on this board is supporting detail — when a DM went out, when
 * a website was last probed — and none of it is what the operator is looking at
 * when the page paints.
 */
function useLocalTimestamp(
  iso: string | null,
  options: Intl.DateTimeFormatOptions,
): string | null {
  const hydrated = useIsHydrated();
  if (!hydrated || !iso) return null;
  return new Date(iso).toLocaleString(undefined, options);
}

function formatFollowers(count: number | null): string {
  if (count === null) return "—";
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K`;
  return String(count);
}

export function ProspectBoard({
  cities,
  city,
  categories,
  shown,
  matching,
  maxRows,
  uncheckedWebsites,
  status,
  web,
  search,
  withPhoneOnly,
  includeArchived,
  openId,
}: {
  cities: CityTab[];
  city: string | null;
  categories: BoardCategory[];
  shown: number;
  matching: number;
  maxRows: number;
  uncheckedWebsites: number;
  status: InstagramStatus | "all";
  web: InstagramWebStatus | "all";
  search: string;
  withPhoneOnly: boolean;
  includeArchived: boolean;
  openId: string | null;
}): React.JSX.Element {
  const pathname = usePathname();
  const params = useSearchParams();

  /**
   * A URL with some parameters changed and the rest kept.
   *
   * Filters live in the URL rather than in component state so that the back
   * button works, a filtered board can be bookmarked, and the server can do the
   * filtering — which it must, because the counts in the tabs and the group
   * headers are aggregates over the whole table and cannot be derived from the
   * rows on screen.
   */
  const href = useCallback(
    (overrides: Record<string, string | null>): string => {
      const next = new URLSearchParams(params.toString());
      for (const [key, value] of Object.entries(overrides)) {
        if (value === null || value === "") next.delete(key);
        else next.set(key, value);
      }
      const query = next.toString();
      return query ? `${pathname}?${query}` : pathname;
    },
    [params, pathname],
  );

  const filtered =
    search !== "" || status !== "all" || web !== "all" || withPhoneOnly || includeArchived;

  return (
    <div className="flex flex-col gap-4">
      <CityTabs cities={cities} current={city} href={href} />

      <FilterBar
        href={href}
        status={status}
        web={web}
        search={search}
        withPhoneOnly={withPhoneOnly}
        includeArchived={includeArchived}
        filtered={filtered}
      />

      <BoardSummary
        shown={shown}
        matching={matching}
        maxRows={maxRows}
        uncheckedWebsites={uncheckedWebsites}
      />

      {categories.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border px-6 py-12 text-center text-sm text-muted-foreground">
          Nothing matches that filter.
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          {categories.map((group, index) => (
            <CategoryGroup
              key={group.category}
              group={group}
              // The first group is open and the rest are shut. Opening all of
              // them would put the operator back in the flat list this page
              // exists to break up; opening none would make every visit start
              // with a click.
              defaultOpen={index === 0}
              openId={openId}
              href={href}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------
 * City tabs
 * ---------------------------------------------------------------------- */

function CityTabs({
  cities,
  current,
  href,
}: {
  cities: CityTab[];
  current: string | null;
  href: (overrides: Record<string, string | null>) => string;
}): React.JSX.Element | null {
  if (cities.length === 0) return null;

  return (
    <nav
      aria-label="City"
      // Scrolls rather than wraps: a workspace with a dozen towns in it should
      // not push the table down the page.
      className="flex gap-1 overflow-x-auto border-b border-border pb-px"
    >
      {cities.map((tab) => {
        const active = tab.place === current;
        return (
          <Link
            key={tab.place}
            href={href({ city: tab.place, open: null })}
            aria-current={active ? "page" : undefined}
            className={cn(
              "flex shrink-0 items-baseline gap-1.5 rounded-t-md border-b-2 px-3 py-2 text-sm whitespace-nowrap transition-colors",
              "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
              active
                ? "border-primary text-foreground"
                : "border-transparent text-muted-foreground hover:border-border hover:text-foreground",
            )}
          >
            {tab.place}
            <span
              className={cn(
                "font-mono text-xs tabular-nums",
                active ? "text-primary" : "text-muted-foreground/70",
              )}
            >
              {tab.prospects.toLocaleString()}
            </span>
          </Link>
        );
      })}
    </nav>
  );
}

/* -------------------------------------------------------------------------
 * Filters
 * ---------------------------------------------------------------------- */

function FilterBar({
  href,
  status,
  web,
  search,
  withPhoneOnly,
  includeArchived,
  filtered,
}: {
  href: (overrides: Record<string, string | null>) => string;
  status: InstagramStatus | "all";
  web: InstagramWebStatus | "all";
  search: string;
  withPhoneOnly: boolean;
  includeArchived: boolean;
  filtered: boolean;
}): React.JSX.Element {
  const router = useRouter();
  const searchId = useId();
  const statusId = useId();
  const webId = useId();

  /** Navigates on change, so a filter takes effect without a submit button. */
  function go(overrides: Record<string, string | null>): void {
    router.push(href({ ...overrides, open: null }));
  }

  return (
    <section
      aria-label="Filters"
      className="flex flex-wrap items-end gap-x-4 gap-y-3 rounded-lg border border-border bg-card px-3 py-3"
    >
      <form
        className="flex flex-col gap-1"
        onSubmit={(event) => {
          event.preventDefault();
          const value = new FormData(event.currentTarget).get("q");
          go({ q: typeof value === "string" && value.trim() ? value.trim() : null });
        }}
      >
        <label htmlFor={searchId} className="text-[0.65rem] tracking-wide text-muted-foreground uppercase">
          Search
        </label>
        <Input
          id={searchId}
          type="search"
          name="q"
          defaultValue={search}
          placeholder="name, area or number"
          className="h-8 w-56 text-xs"
        />
      </form>

      <div className="flex flex-col gap-1">
        <label htmlFor={statusId} className="text-[0.65rem] tracking-wide text-muted-foreground uppercase">
          Outreach
        </label>
        <Select
          id={statusId}
          value={status}
          onChange={(value) => {
            go({ status: value === "all" ? null : value });
          }}
        >
          <option value="all">any status</option>
          {INSTAGRAM_STATUSES.map((value) => (
            <option key={value} value={value}>
              {STATUS_LABELS[value]}
            </option>
          ))}
        </Select>
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor={webId} className="text-[0.65rem] tracking-wide text-muted-foreground uppercase">
          Web
        </label>
        <Select
          id={webId}
          value={web}
          onChange={(value) => {
            go({ web: value === "all" ? null : value });
          }}
        >
          <option value="all">any web presence</option>
          {INSTAGRAM_WEB_STATUSES.map((value) => (
            <option key={value} value={value}>
              {WEB_LABELS[value]}
            </option>
          ))}
        </Select>
      </div>

      <Toggle
        checked={withPhoneOnly}
        onChange={(next) => {
          go({ phone: next ? "1" : null });
        }}
        label="has a number"
        hint="only rows you can call"
      />

      <Toggle
        checked={includeArchived}
        onChange={(next) => {
          go({ archived: next ? "1" : null });
        }}
        label="show archived"
        hint="set aside for later"
      />

      {filtered ? (
        <Link
          href={href({
            q: null,
            status: null,
            web: null,
            phone: null,
            archived: null,
            open: null,
          })}
          className="mb-1 rounded-sm text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          Clear
        </Link>
      ) : null}
    </section>
  );
}

function Toggle({
  checked,
  onChange,
  label,
  hint,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  hint: string;
}): React.JSX.Element {
  const id = useId();

  return (
    <div className="mb-0.5 flex items-center gap-2">
      <input
        id={id}
        type="checkbox"
        checked={checked}
        onChange={(event) => {
          onChange(event.currentTarget.checked);
        }}
        className="size-4 shrink-0 rounded border-input accent-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      />
      <label htmlFor={id} className="text-xs">
        {label}{" "}
        <span className="text-muted-foreground">{hint}</span>
      </label>
    </div>
  );
}

/**
 * A native `<select>`, matching the one in `scrape-panel.tsx`.
 *
 * Native rather than the Base UI listbox used elsewhere for the same reason
 * that panel gives: these are filters the operator changes constantly, and a
 * listbox that has to be opened is slower than one that does not.
 */
function Select({
  id,
  value,
  onChange,
  children,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <select
      id={id}
      value={value}
      onChange={(event) => {
        onChange(event.currentTarget.value);
      }}
      className={cn(
        "h-8 rounded-md border border-input bg-transparent px-2 text-xs shadow-xs",
        "focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none",
      )}
    >
      {children}
    </select>
  );
}

/* -------------------------------------------------------------------------
 * Summary line
 * ---------------------------------------------------------------------- */

/**
 * How many rows are on screen, and what the worker still owes.
 *
 * The unchecked-websites count is here rather than hidden in a settings page
 * because it explains the dashes in the WEB column. Without it, a freshly
 * scraped city looks like a broken feature rather than one that is still
 * working.
 */
function BoardSummary({
  shown,
  matching,
  maxRows,
  uncheckedWebsites,
}: {
  shown: number;
  matching: number;
  maxRows: number;
  uncheckedWebsites: number;
}): React.JSX.Element {
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);
  const router = useRouter();

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
      <p className="tabular-nums">
        <span className="font-mono text-foreground">{shown.toLocaleString()}</span>
        {matching > shown ? (
          <>
            {" of "}
            <span className="font-mono text-foreground">{matching.toLocaleString()}</span>
            {" shown — the board caps at "}
            <span className="font-mono">{maxRows.toLocaleString()}</span>
            {", so narrow the filter to see the rest"}
          </>
        ) : (
          " in this city"
        )}
      </p>

      {uncheckedWebsites > 0 ? (
        <p className="flex flex-wrap items-center gap-2">
          <span className="tabular-nums">
            <span className="font-mono text-foreground">
              {uncheckedWebsites.toLocaleString()}
            </span>{" "}
            website{uncheckedWebsites === 1 ? "" : "s"} not checked yet
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={pending}
            onClick={() => {
              setMessage(null);
              startTransition(async () => {
                const result = await checkWebsitesAction();
                setMessage(
                  result.ok
                    ? "Queued. The worker will fill the web column in as it goes — refresh in a minute."
                    : result.error,
                );
                if (result.ok) router.refresh();
              });
            }}
          >
            {pending ? "Queueing…" : "Check them now"}
          </Button>
        </p>
      ) : null}

      {message ? (
        <p role="status" className="basis-full">
          {message}
        </p>
      ) : null}
    </div>
  );
}

/* -------------------------------------------------------------------------
 * One category
 * ---------------------------------------------------------------------- */

function CategoryGroup({
  group,
  defaultOpen,
  openId,
  href,
}: {
  group: BoardCategory;
  defaultOpen: boolean;
  openId: string | null;
  href: (overrides: Record<string, string | null>) => string;
}): React.JSX.Element {
  // Forced open when the expanded row lives in here, so a link to one prospect
  // does not land on a collapsed section with nothing visible in it.
  const holdsOpenRow = openId !== null && group.rows.some((row) => row.id === openId);
  const [open, setOpen] = useState(defaultOpen || holdsOpenRow);

  return (
    <section className="overflow-hidden rounded-lg border border-border">
      <h2>
        <button
          type="button"
          onClick={() => {
            setOpen((value) => !value);
          }}
          aria-expanded={open}
          className={cn(
            "flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-3 py-3 text-left transition-colors",
            "hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:-outline-offset-2",
          )}
        >
          <span aria-hidden="true" className="font-mono text-xs text-muted-foreground">
            {open ? "▾" : "▸"}
          </span>
          <span className="text-sm font-semibold tracking-wide uppercase">
            {group.category}
          </span>
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {group.prospects.toLocaleString()}
          </span>
          <span className="ml-auto text-xs text-muted-foreground tabular-nums">
            <span className="font-mono text-foreground">{group.untouched}</span> to message ·{" "}
            <span className="font-mono text-foreground">{group.withPhone}</span> with a number
          </span>
          {group.terms.length > 0 ? (
            // On its own line, below everything else in the header. It is
            // reference material — "which phrasings are earning their place?" —
            // and putting it inline would push the counts, which are read every
            // time, off the end of a narrow screen.
            <span className="w-full pl-6 text-[0.6875rem] leading-snug text-muted-foreground">
              found via {group.terms.slice(0, TERMS_SHOWN).join(", ")}
              {group.terms.length > TERMS_SHOWN
                ? ` +${group.terms.length - TERMS_SHOWN} more`
                : null}
            </span>
          ) : null}
        </button>
      </h2>

      {open ? (
        group.rows.length === 0 ? (
          <p className="border-t border-border px-3 py-6 text-center text-xs text-muted-foreground">
            Every row in this group was cut off by the board&rsquo;s row cap. Narrow the
            filter to see them.
          </p>
        ) : (
          // The table scrolls inside its own box rather than pushing the page
          // sideways — nine columns do not fit a phone, and a horizontally
          // scrolling document is unusable.
          <div className="overflow-x-auto border-t border-border">
            <table className="w-full min-w-[64rem] border-collapse text-sm">
              <caption className="sr-only">
                {group.category} prospects, with contact details and outreach status
              </caption>
              <thead>
                <tr className="border-b border-border text-[0.65rem] tracking-wide text-muted-foreground uppercase">
                  <Th className="w-[26%]">Business</Th>
                  <Th className="w-[12%]">Area</Th>
                  <Th className="w-[9%]">Look up</Th>
                  <Th className="w-[10%]">Web</Th>
                  <Th className="w-[8%] text-right">Followers</Th>
                  <Th className="w-[13%]">Phone</Th>
                  <Th className="w-[12%]">Outreach</Th>
                  <Th className="w-[10%] text-right">Actions</Th>
                </tr>
              </thead>
              <tbody>
                {group.rows.map((prospect) => (
                  <ProspectRow key={prospect.id} prospect={prospect} openId={openId} href={href} />
                ))}
              </tbody>
            </table>
          </div>
        )
      ) : null}
    </section>
  );
}

function Th({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <th scope="col" className={cn("px-3 py-2 text-left font-medium", className)}>
      {children}
    </th>
  );
}

/* -------------------------------------------------------------------------
 * One prospect
 * ---------------------------------------------------------------------- */

function ProspectRow({
  prospect,
  openId,
  href,
}: {
  prospect: ProspectView;
  openId: string | null;
  href: (overrides: Record<string, string | null>) => string;
}): React.JSX.Element {
  const router = useRouter();
  const expanded = openId === prospect.id;
  const name = prospect.displayName?.trim() || `@${prospect.handle}`;

  return (
    <>
      <tr
        className={cn(
          "border-b border-border/60 transition-colors",
          expanded ? "bg-muted/40" : "hover:bg-muted/30",
          prospect.archived ? "opacity-55" : null,
        )}
      >
        <td className="px-3 py-2.5">
          <button
            type="button"
            onClick={() => {
              // The open row is a URL parameter, not component state, so that
              // the row survives the `router.refresh()` every action performs.
              router.push(href({ open: expanded ? null : prospect.id }), { scroll: false });
            }}
            aria-expanded={expanded}
            className="rounded-sm text-left font-medium hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            {name}
          </button>
          <span className="ml-2 font-mono text-[0.7rem] text-muted-foreground">
            @{prospect.handle}
          </span>
          {prospect.archived ? (
            <span className="ml-2 text-[0.65rem] text-muted-foreground">archived</span>
          ) : null}
        </td>

        <td className="px-3 py-2.5 text-muted-foreground">
          {prospect.area ?? <span aria-label="unknown">—</span>}
        </td>

        <td className="px-3 py-2.5">
          <span className="flex gap-2 text-xs">
            <External href={prospect.links.maps} label={`${name} on Google Maps`}>
              maps
            </External>
            <External href={prospect.links.search} label={`Search the web for ${name}`}>
              search
            </External>
          </span>
        </td>

        <td className="px-3 py-2.5">
          <WebBadge prospect={prospect} />
        </td>

        <td className="px-3 py-2.5 text-right font-mono text-xs tabular-nums">
          {formatFollowers(prospect.followers)}
        </td>

        <td className="px-3 py-2.5">
          {prospect.phone ? (
            <a
              href={`tel:${prospect.phone.replace(/[^\d+]/g, "")}`}
              className="font-mono text-xs underline-offset-4 hover:underline"
            >
              {prospect.phone}
            </a>
          ) : (
            <span className="text-xs text-muted-foreground italic">no phone</span>
          )}
        </td>

        <td className="px-3 py-2.5">
          <StatusPill status={prospect.status} sentAt={prospect.sentAt} />
        </td>

        <td className="px-3 py-2.5 text-right">
          <RowActions prospect={prospect} />
        </td>
      </tr>

      {expanded ? (
        <tr className="border-b border-border bg-muted/20">
          <td colSpan={8} className="px-3 py-4">
            <ProspectDetail prospect={prospect} />
          </td>
        </tr>
      ) : null}
    </>
  );
}

function External({
  href,
  label,
  children,
}: {
  href: string;
  label: string;
  children: React.ReactNode;
}): React.JSX.Element {
  if (!href) {
    return (
      <span aria-hidden="true" className="text-muted-foreground/50">
        —
      </span>
    );
  }

  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={label}
      className="rounded-sm underline underline-offset-4 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    >
      {children}
    </a>
  );
}

function WebBadge({ prospect }: { prospect: ProspectView }): React.JSX.Element {
  const label = WEB_LABELS[prospect.webStatus];

  const badge = (
    <span
      className={cn(
        "inline-block rounded border px-1.5 py-0.5 font-mono text-[0.7rem] whitespace-nowrap",
        WEB_CLASSES[prospect.webStatus],
      )}
    >
      {label}
    </span>
  );

  // The URL itself is worth having behind the badge for the two statuses where
  // the operator's next move is to look at the thing — either to confirm it is
  // really dead, or to see what they are up against.
  if (!prospect.websiteUrl) return badge;

  return (
    <a
      href={prospect.websiteUrl}
      target="_blank"
      rel="noopener noreferrer"
      title={prospect.websiteUrl}
      className="rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    >
      {badge}
    </a>
  );
}

function StatusPill({
  status,
  sentAt,
}: {
  status: InstagramStatus;
  sentAt: string | null;
}): React.JSX.Element {
  // Before the early return: a hook cannot be called conditionally.
  const sentLabel = useLocalTimestamp(sentAt, DATE_AND_TIME);

  if (status === "new") {
    return (
      <span className="font-mono text-xs text-muted-foreground">+ new</span>
    );
  }

  const tone: Record<InstagramStatus, string> = {
    new: "",
    sent: "border-primary/40 bg-primary/10 text-primary",
    skipped: "border-border text-muted-foreground",
    replied: "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
    won: "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
    dnc: "border-destructive/40 bg-destructive/10 text-destructive",
  };

  return (
    <span
      className={cn(
        "inline-block rounded border px-1.5 py-0.5 font-mono text-[0.7rem] whitespace-nowrap",
        tone[status],
      )}
      title={sentLabel ? `Sent ${sentLabel}` : undefined}
    >
      {status === "sent" ? "✓ sent" : STATUS_LABELS[status]}
    </span>
  );
}

/**
 * The per-row controls: archive and delete.
 *
 * Everything else — drafting, sending, changing status — needs the message in
 * front of it and lives in the expanded row. These two do not, and they are the
 * two the operator uses while scanning rather than while working, which is why
 * they are the two on the row.
 *
 * Delete asks twice. Archive does not: it is reversible from the "show archived"
 * filter, and a confirmation on a reversible action trains the operator to click
 * through the confirmation on the irreversible one.
 */
function RowActions({ prospect }: { prospect: ProspectView }): React.JSX.Element {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function run(action: () => Promise<{ ok: true } | { ok: false; error: string }>): void {
    setError(null);
    startTransition(async () => {
      const result = await action();
      if (!result.ok) {
        setError(result.error);
        return;
      }
      router.refresh();
    });
  }

  return (
    <span className="flex flex-col items-end gap-1">
      <span className="flex justify-end gap-2 text-xs">
        <button
          type="button"
          disabled={pending}
          onClick={() =>
            run(() =>
              setArchivedAction({ prospectId: prospect.id, archived: !prospect.archived }),
            )
          }
          className="rounded-sm text-muted-foreground underline underline-offset-4 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50"
        >
          {prospect.archived ? "restore" : "archive"}
        </button>
        <button
          type="button"
          disabled={pending}
          onClick={() => {
            if (!confirmDelete) {
              setConfirmDelete(true);
              return;
            }
            run(() => deleteProspectAction(prospect.id));
          }}
          className={cn(
            "rounded-sm underline underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50",
            confirmDelete
              ? "font-medium text-destructive"
              : "text-muted-foreground hover:text-destructive",
          )}
        >
          {confirmDelete ? "really?" : "delete"}
        </button>
      </span>
      {error ? (
        <span role="alert" className="max-w-56 text-right text-[0.65rem] text-destructive">
          {error}
        </span>
      ) : null}
    </span>
  );
}

/* -------------------------------------------------------------------------
 * The expanded row: bio, draft, notes, send
 * ---------------------------------------------------------------------- */

/**
 * The whole DM workflow, inside the row it belongs to.
 *
 * Read the bio, write the message, copy it, open the thread, record what
 * happened — top to bottom, with nothing to hold in your head between two
 * screens. This is the part carried over unchanged in substance from the card
 * layout that preceded the board, because the workflow was never the problem;
 * the density was.
 *
 * The one place this differs from its WhatsApp ancestor is the copy step, and
 * it differs because it has to. `wa.me` takes a `?text=` parameter and opens
 * with the message in the box; Instagram has no equivalent on any of its URL
 * schemes, so the message goes to the clipboard and the operator pastes it.
 * That is one extra keystroke per prospect and there is no way around it.
 */
function ProspectDetail({ prospect }: { prospect: ProspectView }): React.JSX.Element {
  const router = useRouter();
  const bodyId = useId();
  const notesId = useId();

  // Seeded from the stored draft, then owned by the textarea. What gets
  // recorded on "Mark sent" is this value, not `prospect.draftBody` — the
  // operator's edit is the message that was actually sent.
  const [body, setBody] = useState(prospect.draftBody ?? "");
  const [notes, setNotes] = useState(prospect.notes ?? "");
  const [showNotes, setShowNotes] = useState(false);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const sentLabel = useLocalTimestamp(prospect.sentAt, DATE_AND_TIME);
  const checkedLabel = useLocalTimestamp(prospect.webCheckedAt, DATE_ONLY);

  const finished = prospect.status === "won" || prospect.status === "dnc";
  const canMessage = body.trim().length > 0 && !finished;

  function run(action: () => Promise<{ ok: true } | { ok: false; error: string }>): void {
    setStatus(null);
    setError(null);
    startTransition(async () => {
      const result = await action();
      if (!result.ok) {
        setError(result.error);
        return;
      }
      router.refresh();
    });
  }

  function draft(): void {
    setStatus(null);
    setError(null);
    setWarnings([]);
    startTransition(async () => {
      const result = await draftDmAction(prospect.id);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setBody(result.body);
      setWarnings(result.warnings);
      setStatus("Draft written. Read it before you send it.");
      router.refresh();
    });
  }

  /**
   * Fired from the anchor's `onClick`, deliberately without `await` in the
   * handler.
   *
   * The anchor's own navigation opens the DM thread natively, so it is never
   * caught by a popup blocker. Awaiting the clipboard promise before opening
   * the tab — the obvious way to write this — would spend the user-activation
   * token on the await and let the browser refuse the new window.
   */
  function copyToClipboard(): void {
    setError(null);
    navigator.clipboard.writeText(body).then(
      () => setStatus("Copied — paste it into the DM box."),
      () =>
        setError(
          "Could not reach the clipboard. Select the message above and copy it by hand.",
        ),
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <a
          href={prospect.links.profile}
          target="_blank"
          rel="noopener noreferrer"
          className="font-mono font-medium text-primary underline-offset-4 hover:underline"
        >
          @{prospect.handle} ↗
        </a>
        {prospect.websiteUrl ? (
          <a
            href={prospect.websiteUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="underline-offset-4 hover:underline"
          >
            {prospect.websiteUrl.replace(/^https?:\/\//, "")}
          </a>
        ) : null}
        {checkedLabel ? <span>web checked {checkedLabel}</span> : null}
      </div>

      {prospect.bio ? (
        <p className="rounded-md bg-muted/60 px-3 py-2 text-xs leading-relaxed">
          {prospect.bio}
        </p>
      ) : (
        <p className="text-xs text-muted-foreground">
          No bio was captured. Open the profile, then add anything useful to notes below —
          the draft reads them.
        </p>
      )}

      {prospect.status === "sent" && prospect.sentBody ? (
        <div className="flex flex-col gap-1">
          <p className="text-xs text-muted-foreground">Sent {sentLabel ?? ""}</p>
          <pre className="max-h-40 overflow-auto rounded-md bg-muted px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap">
            {prospect.sentBody}
          </pre>
        </div>
      ) : null}

      {!finished && (body.length > 0 || prospect.status === "new") ? (
        <div className="flex flex-col gap-2">
          <label htmlFor={bodyId} className="text-xs text-muted-foreground">
            The message
          </label>
          <Textarea
            id={bodyId}
            value={body}
            onChange={(event) => setBody(event.target.value)}
            rows={4}
            placeholder="Write the DM, or press “Write the DM” to have it drafted."
            className="max-w-3xl font-mono text-xs leading-relaxed"
          />
          <p className="text-xs text-muted-foreground tabular-nums">
            {body.trim().length}
            {" characters · Instagram’s limit is 1000"}
          </p>
        </div>
      ) : null}

      {warnings.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {warnings.map((warning) => (
            <li
              key={warning}
              className="max-w-3xl rounded-md border border-border bg-muted/50 px-3 py-2 text-xs"
            >
              <span aria-hidden="true">▲</span> {warning}
            </li>
          ))}
        </ul>
      ) : null}

      {showNotes ? (
        <div className="flex max-w-3xl flex-col gap-2">
          <label htmlFor={notesId} className="text-xs text-muted-foreground">
            Notes — the draft reads these
          </label>
          <Textarea
            id={notesId}
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
            rows={3}
            placeholder="Paste the full bio, or anything you noticed on their profile."
            className="text-xs"
          />
          <div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() =>
                run(async () => {
                  const result = await setNotesAction({
                    prospectId: prospect.id,
                    notes: notes.trim() === "" ? null : notes,
                  });
                  if (result.ok) setStatus("Notes saved.");
                  return result;
                })
              }
            >
              Save notes
            </Button>
          </div>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        {!finished ? (
          <Button type="button" size="sm" disabled={pending} onClick={draft}>
            {body.length > 0 ? "Rewrite the DM" : "Write the DM"}
          </Button>
        ) : null}

        {canMessage ? (
          <a
            href={prospect.links.dm}
            target="_blank"
            rel="noopener noreferrer"
            onClick={copyToClipboard}
            className={cn(buttonVariants({ variant: "outline", size: "sm" }))}
          >
            Copy &amp; open DM ↗
          </a>
        ) : null}

        {canMessage ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={pending}
            onClick={() => run(() => markSentAction({ prospectId: prospect.id, body }))}
          >
            Mark as sent
          </Button>
        ) : null}

        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => setShowNotes((open) => !open)}
          aria-expanded={showNotes}
        >
          {showNotes ? "Hide notes" : "Notes"}
        </Button>

        <StatusMenu
          prospect={prospect}
          pending={pending}
          onPick={(next) => run(() => setStatusAction({ prospectId: prospect.id, status: next }))}
        />
      </div>

      {status ? (
        <p role="status" className="text-xs text-muted-foreground">
          {status}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      <p className="text-[0.65rem] text-muted-foreground">
        <span className="font-mono">found via</span> {prospect.sourceQuery}
      </p>
    </div>
  );
}

/**
 * The status transitions, as plain buttons.
 *
 * Not a dropdown: there are five of them, the operator uses two of them all day
 * ("skipped" and "replied"), and a menu would put both behind a click. The two
 * destructive ones are visually separated rather than hidden — `dnc` in
 * particular is the one status this system will not let you undo by accident,
 * and it should look like it.
 */
function StatusMenu({
  prospect,
  pending,
  onPick,
}: {
  prospect: ProspectView;
  pending: boolean;
  onPick: (status: InstagramStatus) => void;
}): React.JSX.Element {
  const [confirmDnc, setConfirmDnc] = useState(false);

  const offered = INSTAGRAM_STATUSES.filter(
    (value) => value !== prospect.status && value !== "sent" && value !== "dnc",
  );

  return (
    <span className="flex flex-wrap items-center gap-2">
      {offered.map((value) => (
        <Button
          key={value}
          type="button"
          size="sm"
          variant="ghost"
          disabled={pending}
          onClick={() => onPick(value)}
        >
          {STATUS_LABELS[value]}
        </Button>
      ))}

      {prospect.status !== "dnc" ? (
        <Button
          type="button"
          size="sm"
          variant={confirmDnc ? "destructive" : "ghost"}
          disabled={pending}
          onClick={() => {
            if (!confirmDnc) {
              setConfirmDnc(true);
              return;
            }
            onPick("dnc");
          }}
        >
          {confirmDnc ? "Confirm — never contact" : "Do not contact"}
        </Button>
      ) : null}
    </span>
  );
}
