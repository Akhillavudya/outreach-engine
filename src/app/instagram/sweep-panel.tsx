"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useMemo, useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { estimateMs, formatDuration, planRuns } from "@/server/instagram/batch";
import {
  controlBatchAction,
  findLocalitiesAction,
  startBatchAction,
} from "@/server/instagram/actions";
import type { InstagramBatchStatus } from "@/server/instagram/repository";
import { ENGINES, MAX_PAGES, QUERY_STYLES, type Engine, type QueryStyle } from "@/server/instagram/search";
import { CATEGORY_FAMILIES } from "@/server/instagram/taxonomy";

import { Field, NativeSelect } from "./form-field";

/**
 * "Sweep a city" — the overnight batch.
 *
 * The panel above this one finds one kind of business in one place. This one
 * finds sixteen kinds in forty places, which is not the same feature with a
 * bigger number: a single search is something you watch, and a sweep is
 * something you start before bed and read in the morning. Nearly everything
 * below follows from that difference.
 *
 * ## What the operator is actually deciding
 *
 * Three things, and the panel is laid out in that order: *where* (a city, then
 * which parts of it), *what* (which categories), and *how deep* (pages per
 * search). Everything else is a default that has been thought about once so it
 * does not have to be thought about nightly.
 *
 * ## Why the estimate is so prominent
 *
 * Because "720 searches" is a number nobody can convert into a decision, and
 * "about 14 hours" is one that answers the only question being asked: can I
 * start this now, or does it have to wait until tonight? It is computed from the
 * same constants the worker paces itself with, so it cannot quietly drift into
 * fiction.
 *
 * ## Why it does not clear itself
 *
 * A finished sweep keeps its numbers on screen for the same reason a finished
 * run does. "412 new prospects across 47 localities" is the answer to "was last
 * night worth it", and a form that reset to empty would throw it away.
 */

export interface BatchView {
  id: string;
  city: string;
  status: InstagramBatchStatus;
  totalRuns: number;
  finishedRuns: number;
  newProspects: number;
  profilesSeen: number;
  pages: number;
  localities: string[];
  categoryIds: string[];
  note: string | null;
  createdAt: string;
  finishedAt: string | null;
  /** What it is searching for right now, or about to. */
  current: { category: string; searchTerm: string | null; locality: string | null } | null;
}

export interface LocalityView {
  name: string;
  kind: string;
}

/** How often the page re-reads a sweep that is still going. */
const POLL_MS = 5_000;

/**
 * How many localities are ticked when a lookup comes back.
 *
 * Enough to be a real sweep, few enough that the default does not commit
 * somebody's laptop to four days of scraping because they pressed one button.
 * The list is ordered with the largest, most business-dense places first, so the
 * ones that get ticked are the ones worth searching.
 */
const DEFAULT_LOCALITY_COUNT = 25;

const STATUS_LABELS: Record<InstagramBatchStatus, string> = {
  running: "Sweeping",
  paused: "Paused",
  blocked: "Waiting out a block",
  done: "Finished",
  stopped: "Stopped",
};

function isLive(status: InstagramBatchStatus): boolean {
  return status === "running" || status === "blocked";
}

function isOver(status: InstagramBatchStatus): boolean {
  return status === "done" || status === "stopped";
}

export function SweepPanel({
  activeBatch,
  recentBatches,
}: {
  activeBatch: BatchView | null;
  recentBatches: BatchView[];
}): React.JSX.Element {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  const [city, setCity] = useState("");
  const [localities, setLocalities] = useState<LocalityView[] | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [categories, setCategories] = useState<Set<string>>(new Set());
  const [pages, setPages] = useState(2);
  const [engine, setEngine] = useState<Engine>("ddg");
  const [style, setStyle] = useState<QueryStyle>("natural");
  const [lookingUp, setLookingUp] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);

  const cityId = useId();
  const pagesId = useId();
  const engineId = useId();
  const styleId = useId();

  const batch = activeBatch ?? recentBatches[0] ?? null;
  const busy = activeBatch !== null && !isOver(activeBatch.status);

  // Polled while a sweep is live, and only then. `router.refresh()` re-runs the
  // server component, so the numbers on screen come from the database rather
  // than from a second client-side count that could disagree with it.
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => {
      router.refresh();
    }, POLL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [busy, router]);

  // The plan is computed here, on every keystroke, from the same pure function
  // the action uses to write it. That is the point: the number under the button
  // is not an approximation of what Start will do, it is what Start will do.
  const plan = useMemo(
    () =>
      planRuns({
        city: city.trim() || "—",
        categoryIds: [...categories],
        localities: [...chosen],
      }),
    [city, categories, chosen],
  );

  const duration = formatDuration(estimateMs(plan.length, pages));

  function lookUp(): void {
    setError(null);
    setLookingUp(true);
    startTransition(async () => {
      const result = await findLocalitiesAction(city);
      setLookingUp(false);
      if (!result.ok) {
        setError(result.error);
        setLocalities(null);
        return;
      }
      setLocalities(result.localities);
      setChosen(
        new Set(result.localities.slice(0, DEFAULT_LOCALITY_COUNT).map((l) => l.name)),
      );
    });
  }

  function start(): void {
    setError(null);
    startTransition(async () => {
      const result = await startBatchAction({
        city: city.trim(),
        categoryIds: [...categories],
        localities: [...chosen],
        engine,
        style,
        pages,
        region: "us",
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      router.refresh();
    });
  }

  function control(action: "pause" | "resume" | "stop"): void {
    if (!activeBatch) return;
    setError(null);
    startTransition(async () => {
      const result = await controlBatchAction({ batchId: activeBatch.id, action });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      router.refresh();
    });
  }

  return (
    <section
      aria-labelledby="sweep-heading"
      className="rounded-lg border border-border bg-card p-4 sm:p-5"
    >
      <h2 id="sweep-heading" className="text-sm font-semibold tracking-tight">
        Sweep a city
      </h2>
      <p className="mt-1 max-w-prose text-xs text-muted-foreground">
        Searches every category you pick in every part of the city you pick, one search at a
        time, paced so the search engine does not block you. It takes hours — start it and
        close the laptop lid only if your worker keeps running.
      </p>

      {busy ? null : (
        <div className="mt-4 flex flex-col gap-5">
          <WhereStep
            cityId={cityId}
            city={city}
            onCity={(value) => {
              setCity(value);
              // The locality list belongs to the city it was fetched for.
              // Leaving it up while the name changes underneath is how someone
              // sweeps Austin's neighbourhoods across Los Angeles.
              setLocalities(null);
              setChosen(new Set());
            }}
            onLookUp={lookUp}
            lookingUp={lookingUp}
            localities={localities}
            chosen={chosen}
            onChosen={setChosen}
          />

          <WhatStep categories={categories} onCategories={setCategories} />

          <div className="flex flex-col gap-3 border-t border-border pt-4 sm:flex-row sm:flex-wrap sm:items-end">
            <Field
              id={pagesId}
              label="Pages per search"
              hint="2 is plenty across many localities"
              className="sm:w-44"
            >
              <Input
                id={pagesId}
                type="number"
                min={1}
                max={MAX_PAGES}
                step={1}
                value={pages}
                onChange={(event) => {
                  setPages(Number(event.currentTarget.value) || 1);
                }}
              />
            </Field>

            <div className="flex-1" />

            <Estimate searches={plan.length} duration={duration} />

            <Button
              type="button"
              onClick={start}
              disabled={pending || plan.length === 0 || city.trim().length < 2}
            >
              {pending ? "Starting…" : "Start the sweep"}
            </Button>
          </div>

          <div>
            <button
              type="button"
              onClick={() => {
                setShowAdvanced((open) => !open);
              }}
              aria-expanded={showAdvanced}
              className="rounded-sm text-xs text-muted-foreground underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              {showAdvanced ? "Hide options" : "More options"}
            </button>
          </div>

          {showAdvanced ? (
            <div className="flex flex-col gap-3 border-t border-border pt-3 sm:flex-row sm:flex-wrap sm:items-end">
              <Field
                id={engineId}
                label="Search engine"
                hint="Google blocks automated browsers"
                className="sm:w-56"
              >
                <NativeSelect
                  id={engineId}
                  value={engine}
                  onChange={(event) => {
                    setEngine(event.currentTarget.value as Engine);
                  }}
                >
                  {Object.entries(ENGINES).map(([value, config]) => (
                    <option key={value} value={value}>
                      {config.label}
                    </option>
                  ))}
                </NativeSelect>
              </Field>

              <Field
                id={styleId}
                label="Query style"
                hint="Natural phrasing finds more profiles"
                className="sm:w-56"
              >
                <NativeSelect
                  id={styleId}
                  value={style}
                  onChange={(event) => {
                    setStyle(event.currentTarget.value as QueryStyle);
                  }}
                >
                  {Object.entries(QUERY_STYLES).map(([value, config]) => (
                    <option key={value} value={value}>
                      {config.label}
                    </option>
                  ))}
                </NativeSelect>
              </Field>
            </div>
          ) : null}
        </div>
      )}

      {error ? (
        <p
          role="alert"
          className="mt-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {error}
        </p>
      ) : null}

      {batch ? (
        <BatchStatus
          batch={batch}
          onControl={control}
          pending={pending}
          controllable={activeBatch !== null}
        />
      ) : null}

      {recentBatches.length > 1 ? <SweepHistory batches={recentBatches.slice(1)} /> : null}
    </section>
  );
}

/* -------------------------------------------------------------------------
 * Step one: where
 * ---------------------------------------------------------------------- */

function WhereStep({
  cityId,
  city,
  onCity,
  onLookUp,
  lookingUp,
  localities,
  chosen,
  onChosen,
}: {
  cityId: string;
  city: string;
  onCity: (value: string) => void;
  onLookUp: () => void;
  lookingUp: boolean;
  localities: LocalityView[] | null;
  chosen: Set<string>;
  onChosen: (next: Set<string>) => void;
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <Field
          id={cityId}
          label="City"
          hint="Add the state or country if the name is ambiguous"
          className="sm:flex-1 sm:min-w-52"
        >
          <Input
            id={cityId}
            value={city}
            onChange={(event) => {
              onCity(event.currentTarget.value);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              // A form would submit here. There is no form — the sweep is
              // started by a button that is three decisions away — so Enter is
              // wired to the thing the operator plainly means by it.
              event.preventDefault();
              if (city.trim().length >= 2) onLookUp();
            }}
            placeholder="Los Angeles"
            maxLength={120}
          />
        </Field>

        <Button
          type="button"
          variant="secondary"
          onClick={onLookUp}
          disabled={lookingUp || city.trim().length < 2}
        >
          {lookingUp ? "Looking…" : "Find localities"}
        </Button>
      </div>

      {localities ? (
        <LocalityPicker localities={localities} chosen={chosen} onChosen={onChosen} />
      ) : (
        <p className="text-xs text-muted-foreground">
          Optional. Without localities the sweep searches the city as a whole, which finds
          the same few hundred well-known businesses every time — splitting it by
          neighbourhood is what turns that into a few thousand.
        </p>
      )}
    </div>
  );
}

/**
 * The locality tickboxes.
 *
 * A plain list of checkboxes rather than a multi-select or a tag input, because
 * the operator's actual task is scanning forty names for the handful they do not
 * want. That is a reading task, and a control that hides thirty-nine of them
 * behind a dropdown makes it impossible.
 */
function LocalityPicker({
  localities,
  chosen,
  onChosen,
}: {
  localities: LocalityView[];
  chosen: Set<string>;
  onChosen: (next: Set<string>) => void;
}): React.JSX.Element {
  const groupLabel = useId();

  if (localities.length === 0) {
    return (
      <p className="rounded-md border border-dashed border-border px-3 py-3 text-xs text-muted-foreground">
        OpenStreetMap lists no named neighbourhoods inside that city. The sweep will search
        the city as a whole, which still works — it just finds fewer businesses.
      </p>
    );
  }

  function toggle(name: string): void {
    const next = new Set(chosen);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    onChosen(next);
  }

  return (
    <fieldset className="rounded-md border border-border">
      <legend className="sr-only" id={groupLabel}>
        Localities to search
      </legend>

      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
        <p className="text-xs font-medium">
          <span className="font-mono tabular-nums">{chosen.size}</span> of{" "}
          <span className="font-mono tabular-nums">{localities.length}</span> localities
        </p>
        <div className="flex gap-3">
          <TextButton
            onClick={() => {
              onChosen(new Set(localities.map((l) => l.name)));
            }}
          >
            Select all
          </TextButton>
          <TextButton
            onClick={() => {
              onChosen(new Set());
            }}
          >
            Clear
          </TextButton>
        </div>
      </div>

      <ul className="grid max-h-64 grid-cols-1 gap-x-4 gap-y-1 overflow-y-auto p-3 sm:grid-cols-2 lg:grid-cols-3">
        {localities.map((locality) => (
          <li key={locality.name}>
            <label className="flex cursor-pointer items-center gap-2 rounded-sm py-0.5 text-xs">
              <input
                type="checkbox"
                checked={chosen.has(locality.name)}
                onChange={() => {
                  toggle(locality.name);
                }}
                className="size-4 shrink-0 rounded-sm border-input accent-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              />
              <span className="truncate" title={locality.name}>
                {locality.name}
              </span>
            </label>
          </li>
        ))}
      </ul>
    </fieldset>
  );
}

/* -------------------------------------------------------------------------
 * Step two: what
 * ---------------------------------------------------------------------- */

/**
 * The category tree.
 *
 * Each family can be ticked whole or opened and picked through. The family-level
 * checkbox is deliberately three-state in appearance — checked, indeterminate,
 * empty — because "half of this family" is the commonest real selection and a
 * plain checkbox would show it as unticked.
 */
function WhatStep({
  categories,
  onCategories,
}: {
  categories: Set<string>;
  onCategories: (next: Set<string>) => void;
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-3 border-t border-border pt-4">
      <p className="text-xs font-medium">What to look for</p>

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
        {CATEGORY_FAMILIES.map((family) => {
          const ids = family.categories.map((category) => category.id);
          const picked = ids.filter((id) => categories.has(id));
          const all = picked.length === ids.length;

          return (
            <fieldset
              key={family.id}
              className="flex flex-col gap-2 rounded-md border border-border p-3"
            >
              <legend className="sr-only">{family.label}</legend>

              <label className="flex cursor-pointer items-start gap-2">
                <input
                  type="checkbox"
                  checked={all}
                  ref={(node) => {
                    if (node) node.indeterminate = picked.length > 0 && !all;
                  }}
                  onChange={() => {
                    const next = new Set(categories);
                    for (const id of ids) {
                      if (all) next.delete(id);
                      else next.add(id);
                    }
                    onCategories(next);
                  }}
                  className="mt-0.5 size-4 shrink-0 rounded-sm border-input accent-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                />
                <span className="text-xs font-medium">{family.label}</span>
              </label>

              <p className="text-[0.6875rem] leading-snug text-muted-foreground">
                {family.blurb}
              </p>

              <ul className="flex flex-col gap-1 border-t border-border pt-2">
                {family.categories.map((category) => (
                  <li key={category.id}>
                    <label className="flex cursor-pointer items-center gap-2 rounded-sm py-0.5 text-xs">
                      <input
                        type="checkbox"
                        checked={categories.has(category.id)}
                        onChange={() => {
                          const next = new Set(categories);
                          if (next.has(category.id)) next.delete(category.id);
                          else next.add(category.id);
                          onCategories(next);
                        }}
                        className="size-4 shrink-0 rounded-sm border-input accent-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                      />
                      <span className="truncate" title={category.terms.join(", ")}>
                        {category.label}
                      </span>
                      <span className="ml-auto shrink-0 font-mono text-[0.625rem] text-muted-foreground tabular-nums">
                        {category.terms.length}
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            </fieldset>
          );
        })}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------
 * The estimate, and what is happening now
 * ---------------------------------------------------------------------- */

function Estimate({
  searches,
  duration,
}: {
  searches: number;
  duration: string;
}): React.JSX.Element {
  return (
    <p
      // Announced politely: it changes as the operator ticks boxes, and it is
      // the number their decision actually rests on.
      aria-live="polite"
      className="text-xs text-muted-foreground"
    >
      {searches === 0 ? (
        "Pick a city and at least one category."
      ) : (
        <>
          <span className="font-mono font-medium text-foreground tabular-nums">
            {searches.toLocaleString()}
          </span>{" "}
          searches · <span className="text-foreground">{duration}</span>
        </>
      )}
    </p>
  );
}

function BatchStatus({
  batch,
  onControl,
  pending,
  controllable,
}: {
  batch: BatchView;
  onControl: (action: "pause" | "resume" | "stop") => void;
  pending: boolean;
  controllable: boolean;
}): React.JSX.Element {
  const percent =
    batch.totalRuns > 0 ? Math.round((batch.finishedRuns / batch.totalRuns) * 100) : 0;
  const live = isLive(batch.status);

  return (
    <div aria-live="polite" className="mt-4 rounded-md border border-border bg-muted/40 px-3 py-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <StatusDot status={batch.status} />
        <span className="font-medium">{STATUS_LABELS[batch.status]}</span>
        <span className="text-muted-foreground">{batch.city}</span>
        {batch.localities.length > 0 ? (
          <span className="text-muted-foreground">
            {batch.localities.length} localities
          </span>
        ) : null}
      </div>

      <p className="mt-2 text-xs text-muted-foreground tabular-nums">
        Search{" "}
        <span className="font-mono text-foreground">
          {Math.min(batch.finishedRuns + (live ? 1 : 0), batch.totalRuns).toLocaleString()}
        </span>{" "}
        of <span className="font-mono">{batch.totalRuns.toLocaleString()}</span> ·{" "}
        <span className="font-mono">{batch.profilesSeen.toLocaleString()}</span> profiles seen
        ·{" "}
        <strong className="font-mono font-medium text-foreground">
          {batch.newProspects.toLocaleString()} new
        </strong>
      </p>

      {!isOver(batch.status) ? (
        <div
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={batch.totalRuns}
          aria-valuenow={batch.finishedRuns}
          aria-label="Sweep progress"
          className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-border"
        >
          <div
            className="h-full rounded-full bg-primary transition-[width] duration-500 motion-reduce:transition-none"
            style={{ width: `${Math.max(percent, 1)}%` }}
          />
        </div>
      ) : null}

      {batch.current && live ? (
        <p className="mt-2 truncate text-xs text-muted-foreground">
          Now:{" "}
          <span className="text-foreground">
            {batch.current.searchTerm ?? batch.current.category}
          </span>
          {batch.current.locality ? ` in ${batch.current.locality}` : null}
        </p>
      ) : null}

      {batch.note ? <p className="mt-2 text-xs text-foreground">{batch.note}</p> : null}

      {controllable ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {batch.status === "running" ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={pending}
              onClick={() => {
                onControl("pause");
              }}
            >
              Pause
            </Button>
          ) : null}

          {batch.status === "paused" || batch.status === "blocked" ? (
            <Button
              type="button"
              size="sm"
              disabled={pending}
              onClick={() => {
                onControl("resume");
              }}
            >
              Resume
            </Button>
          ) : null}

          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={pending}
            onClick={() => {
              onControl("stop");
            }}
          >
            Stop
          </Button>
        </div>
      ) : null}

      {batch.status === "paused" ? (
        <p className="mt-2 text-xs text-muted-foreground">
          The search that was already running will finish and be recorded. Nothing after it
          starts until you resume.
        </p>
      ) : null}
    </div>
  );
}

function StatusDot({ status }: { status: InstagramBatchStatus }): React.JSX.Element {
  const colour: Record<InstagramBatchStatus, string> = {
    running: "bg-primary animate-pulse motion-reduce:animate-none",
    paused: "bg-muted-foreground",
    blocked: "bg-amber-500",
    done: "bg-emerald-500",
    stopped: "bg-border",
  };

  return (
    <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", colour[status])} />
  );
}

function SweepHistory({ batches }: { batches: BatchView[] }): React.JSX.Element {
  return (
    <details className="mt-3">
      <summary className="cursor-pointer rounded-sm text-xs text-muted-foreground underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
        Earlier sweeps ({batches.length})
      </summary>
      <ul className="mt-2 flex flex-col gap-1">
        {batches.map((batch) => (
          <li
            key={batch.id}
            className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground"
          >
            <StatusDot status={batch.status} />
            <span className="text-foreground">{batch.city}</span>
            <span className="tabular-nums">
              {batch.newProspects.toLocaleString()} new from{" "}
              {batch.finishedRuns.toLocaleString()} searches
            </span>
            <span>{STATUS_LABELS[batch.status]}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

function TextButton({
  onClick,
  children,
}: {
  onClick: () => void;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={onClick}
      className="rounded-sm text-xs text-muted-foreground underline-offset-4 hover:underline hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    >
      {children}
    </button>
  );
}
