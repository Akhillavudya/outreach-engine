"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { startScrapeAction } from "@/server/instagram/actions";
import type { InstagramScrapeRunStatus } from "@/server/instagram/repository";
import {
  ENGINES,
  MAX_PAGES,
  QUERY_STYLES,
  type Engine,
  type QueryStyle,
} from "@/server/instagram/search";

/**
 * "Find prospects" — the search this page is fed by, started from the page
 * itself rather than from a terminal.
 *
 * The scrape does not happen here, and cannot. It needs a real browser, and
 * this component renders in a Vercel function that has none; pressing the
 * button writes a run row and enqueues `instagram.scrape`, which the worker
 * picks up on a machine where Chromium exists. Everything below is therefore
 * about one thing: making a job that runs somewhere else legible to the person
 * who started it.
 *
 * That is also why the panel keeps showing a finished run rather than clearing
 * itself. "47 profiles, 31 new" is the answer to "did that work?", and a form
 * that reset to empty would leave the operator guessing whether anything
 * happened at all.
 */

export interface RunView {
  id: string;
  category: string;
  place: string;
  engine: string;
  style: string;
  pages: number;
  status: InstagramScrapeRunStatus;
  pagesDone: number;
  profilesSeen: number;
  newProspects: number;
  enrichedProspects: number;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

/** How often the page re-reads a run that is still going. */
const POLL_MS = 3_000;

/**
 * How long a `queued` run may sit before the panel suggests why.
 *
 * The worker polls every two seconds, so anything past this is not latency —
 * it is a worker that is not running. That is the single most likely reason
 * this feature appears to do nothing, and the operator cannot be expected to
 * infer it from a job that simply never starts.
 */
const WORKER_HINT_AFTER_MS = 20_000;

const STATUS_LABELS: Record<InstagramScrapeRunStatus, string> = {
  queued: "Queued",
  running: "Searching",
  done: "Finished",
  blocked: "Blocked",
  failed: "Failed",
};

function isActive(status: InstagramScrapeRunStatus): boolean {
  return status === "queued" || status === "running";
}

export function ScrapePanel({
  activeRun,
  recentRuns,
}: {
  activeRun: RunView | null;
  recentRuns: RunView[];
}): React.JSX.Element {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [engine, setEngine] = useState<string>("ddg");
  const [showAdvanced, setShowAdvanced] = useState(false);

  const categoryId = useId();
  const placeId = useId();
  const pagesId = useId();
  const engineId = useId();
  const styleId = useId();
  const regionId = useId();

  const latest = activeRun ?? recentRuns[0] ?? null;
  const busy = activeRun !== null;

  // Poll while the worker still has the run. `router.refresh()` re-runs the
  // server component and streams down new props, so the progress numbers come
  // from the database rather than from a second client-side source of truth
  // that could disagree with it.
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => {
      router.refresh();
    }, POLL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [busy, router]);

  function onSubmit(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    setError(null);

    const form = new FormData(event.currentTarget);
    // `engine` and `style` are asserted rather than parsed: both come from a
    // `<select>` whose options are generated from `ENGINES` and `QUERY_STYLES`,
    // so the only values a browser can submit are the ones in those unions.
    // The action re-validates the whole object with Zod regardless, which is
    // where a hand-crafted request would be caught.
    const input = {
      category: String(form.get("category") ?? "").trim(),
      place: String(form.get("place") ?? "").trim(),
      engine: String(form.get("engine") ?? "ddg") as Engine,
      style: String(form.get("style") ?? "natural") as QueryStyle,
      pages: Number(form.get("pages") ?? 3),
      region: String(form.get("region") ?? "us"),
    };

    startTransition(async () => {
      const result = await startScrapeAction(input);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      router.refresh();
    });
  }

  return (
    <section
      aria-labelledby="find-prospects-heading"
      className="rounded-lg border border-border bg-card p-4 sm:p-5"
    >
      <h2 id="find-prospects-heading" className="text-sm font-semibold tracking-tight">
        Find prospects
      </h2>
      <p className="mt-1 max-w-prose text-xs text-muted-foreground">
        Searches the web for Instagram business accounts and adds them below. The search
        runs on your worker machine, not in the browser — start it here and leave the page
        if you like.
      </p>

      <form onSubmit={onSubmit} className="mt-4 flex flex-col gap-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
          <Field
            id={categoryId}
            label="What they do"
            hint="e.g. cleaning services"
            className="sm:flex-1 sm:min-w-52"
          >
            <Input
              id={categoryId}
              name="category"
              required
              minLength={2}
              maxLength={120}
              defaultValue={latest?.category ?? ""}
              placeholder="cleaning services"
              disabled={busy}
            />
          </Field>

          <Field
            id={placeId}
            label="Where they are"
            hint="e.g. California"
            className="sm:flex-1 sm:min-w-52"
          >
            <Input
              id={placeId}
              name="place"
              required
              minLength={2}
              maxLength={120}
              defaultValue={latest?.place ?? ""}
              placeholder="California"
              disabled={busy}
            />
          </Field>

          <Field id={pagesId} label="Pages" hint={`1–${MAX_PAGES}`} className="sm:w-24">
            <Input
              id={pagesId}
              name="pages"
              type="number"
              min={1}
              max={MAX_PAGES}
              step={1}
              defaultValue={latest?.pages ?? 3}
              disabled={busy}
            />
          </Field>

          <Button type="submit" disabled={busy || pending} className="sm:mb-0">
            {busy ? "Searching…" : pending ? "Starting…" : "Find prospects"}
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
                name="engine"
                defaultValue="ddg"
                disabled={busy}
                onChange={(event) => {
                  setEngine(event.currentTarget.value);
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
              <NativeSelect id={styleId} name="style" defaultValue="natural" disabled={busy}>
                {Object.entries(QUERY_STYLES).map(([value, config]) => (
                  <option key={value} value={value}>
                    {config.label}
                  </option>
                ))}
              </NativeSelect>
            </Field>

            {engine === "google" ? (
              <Field
                id={regionId}
                label="Country"
                hint="Two-letter code, Google only"
                className="sm:w-32"
              >
                <Input
                  id={regionId}
                  name="region"
                  defaultValue="us"
                  maxLength={2}
                  minLength={2}
                  pattern="[A-Za-z]{2}"
                  disabled={busy}
                />
              </Field>
            ) : null}
          </div>
        ) : null}
      </form>

      {error ? (
        <p
          role="alert"
          className="mt-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {error}
        </p>
      ) : null}

      {latest ? <RunStatus run={latest} /> : null}

      {recentRuns.length > 1 ? <RunHistory runs={recentRuns.slice(1)} /> : null}
    </section>
  );
}

/** The current or most recent run, with whatever it has produced so far. */
function RunStatus({ run }: { run: RunView }): React.JSX.Element {
  const active = isActive(run.status);

  return (
    <div
      // Progress is announced politely: it changes every few seconds and is
      // supporting information, not something to interrupt for.
      aria-live="polite"
      className="mt-4 rounded-md border border-border bg-muted/40 px-3 py-3"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <StatusDot status={run.status} />
        <span className="font-medium">{STATUS_LABELS[run.status]}</span>
        <span className="text-muted-foreground">
          {run.category} · {run.place}
        </span>
        <span className="text-muted-foreground">
          {run.engine === "google" ? "Google" : "DuckDuckGo"}
        </span>
      </div>

      <p className="mt-2 text-xs text-muted-foreground tabular-nums">
        Page {run.pagesDone} of {run.pages} · {run.profilesSeen} profiles seen ·{" "}
        <strong className="font-medium text-foreground">{run.newProspects} new</strong>
        {run.enrichedProspects > 0 ? ` · ${run.enrichedProspects} filled in` : null}
      </p>

      {active ? <ProgressBar done={run.pagesDone} total={run.pages} /> : null}

      {run.error ? (
        <p
          className={cn(
            "mt-2 text-xs",
            run.status === "blocked" ? "text-foreground" : "text-destructive",
          )}
        >
          {run.error}
        </p>
      ) : null}

      {run.status === "queued" ? <QueuedHint since={run.createdAt} /> : null}

      {run.status === "done" && run.newProspects === 0 ? (
        <p className="mt-2 text-xs text-muted-foreground">
          Nothing new — every account this search found was already in your list. Try
          another city, or a different way of describing the business.
        </p>
      ) : null}
    </div>
  );
}

/**
 * The "is the worker running?" hint.
 *
 * Rendered only after the run has been waiting longer than a poll interval can
 * explain, and only on the client — the elapsed time depends on when the page
 * is being *viewed*, which the server cannot know without producing markup
 * that disagrees with the first client render.
 */
function QueuedHint({ since }: { since: string }): React.JSX.Element | null {
  const [waited, setWaited] = useState(false);

  useEffect(() => {
    const started = new Date(since).getTime();
    const check = (): void => {
      setWaited(Date.now() - started > WORKER_HINT_AFTER_MS);
    };
    check();
    const timer = setInterval(check, 2_000);
    return () => {
      clearInterval(timer);
    };
  }, [since]);

  if (!waited) return null;

  return (
    <p className="mt-2 text-xs text-muted-foreground">
      Still waiting to start. The worker picks jobs up within a couple of seconds, so this
      usually means it is not running — start it with{" "}
      <code className="rounded bg-muted px-1 py-0.5 font-mono">npm run worker:prod</code> on
      your machine. The search will begin on its own once it does.
    </p>
  );
}

function ProgressBar({ done, total }: { done: number; total: number }): React.JSX.Element {
  const percent = total > 0 ? Math.round((done / total) * 100) : 0;

  return (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={total}
      aria-valuenow={done}
      aria-label="Search progress"
      className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-border"
    >
      <div
        className="h-full rounded-full bg-primary transition-[width] duration-500 motion-reduce:transition-none"
        style={{ width: `${Math.max(percent, 4)}%` }}
      />
    </div>
  );
}

function StatusDot({ status }: { status: InstagramScrapeRunStatus }): React.JSX.Element {
  const colour: Record<InstagramScrapeRunStatus, string> = {
    queued: "bg-muted-foreground",
    running: "bg-primary animate-pulse motion-reduce:animate-none",
    done: "bg-emerald-500",
    blocked: "bg-amber-500",
    failed: "bg-destructive",
  };

  return (
    <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", colour[status])} />
  );
}

function RunHistory({ runs }: { runs: RunView[] }): React.JSX.Element {
  return (
    <details className="mt-3">
      <summary className="cursor-pointer rounded-sm text-xs text-muted-foreground underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
        Earlier searches ({runs.length})
      </summary>
      <ul className="mt-2 flex flex-col gap-1">
        {runs.map((run) => (
          <li
            key={run.id}
            className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground"
          >
            <StatusDot status={run.status} />
            <span className="text-foreground">
              {run.category} · {run.place}
            </span>
            <span className="tabular-nums">
              {run.newProspects} new of {run.profilesSeen} seen
            </span>
            <span>{STATUS_LABELS[run.status]}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

/**
 * A label, its control and a hint, wired together.
 *
 * Native `<select>` rather than the Base UI one used elsewhere: this form is
 * six plain fields submitted in one go, the page's filter form is already
 * native, and a listbox that has to be opened is slower to fill in than one
 * that does not.
 */
function Field({
  id,
  label,
  hint,
  className,
  children,
}: {
  id: string;
  label: string;
  hint?: string;
  className?: string;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <div className={cn("flex flex-col gap-1", className)}>
      <label htmlFor={id} className="text-xs font-medium">
        {label}
      </label>
      {children}
      {hint ? <span className="text-[0.6875rem] text-muted-foreground">{hint}</span> : null}
    </div>
  );
}

function NativeSelect({
  className,
  ...props
}: React.SelectHTMLAttributes<HTMLSelectElement>): React.JSX.Element {
  return (
    <select
      className={cn(
        "h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs",
        "focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none",
        "disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}
