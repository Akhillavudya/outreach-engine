"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  getImportProgressAction,
  type ImportProgress,
} from "@/server/leads/import/actions";

/**
 * Live progress for a running import — `PLAN.md` §8 Phase 2: "background import
 * with progress → downloadable error report".
 *
 * Polls rather than streams. The run writes its counters to the `imports` row
 * after every chunk, so polling reads the same truth a second browser tab would
 * — and unlike an SSE stream it survives the page being closed and reopened,
 * which is exactly what an operator does with a five-minute import.
 */

const POLL_MS = 1_500;

const TERMINAL = new Set(["completed", "failed"]);

export function ImportProgressView({
  initial,
}: {
  initial: ImportProgress;
}): React.JSX.Element {
  const [progress, setProgress] = useState(initial);
  const [pollError, setPollError] = useState<string | null>(null);

  useEffect(() => {
    if (TERMINAL.has(progress.status)) return;

    let cancelled = false;
    const timer = setInterval(() => {
      void (async () => {
        const result = await getImportProgressAction(initial.importId);
        if (cancelled) return;
        if (result.ok) {
          setPollError(null);
          setProgress(result.data);
        } else {
          setPollError(result.error);
        }
      })();
    }, POLL_MS);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [initial.importId, progress.status]);

  const done = TERMINAL.has(progress.status);
  const total = Math.max(progress.rowCount, 1);
  const percent = Math.min(100, Math.round((progress.processedCount / total) * 100));

  return (
    <div className="flex flex-col gap-6">
      <section aria-labelledby="progress" className="flex flex-col gap-3">
        <div className="flex items-baseline justify-between gap-4">
          <h2 id="progress" className="text-sm font-medium tracking-tight">
            {progress.status === "pending"
              ? "Queued"
              : progress.status === "processing"
                ? "Importing"
                : progress.status === "completed"
                  ? "Finished"
                  : "Stopped"}
          </h2>
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {progress.processedCount} / {progress.rowCount} rows
          </span>
        </div>

        <div
          role="progressbar"
          aria-valuenow={percent}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={`Import progress: ${percent}%`}
          className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
        >
          <div
            className={`h-full transition-[width] duration-500 ${
              progress.status === "failed" ? "bg-destructive" : "bg-primary"
            }`}
            style={{ width: `${percent}%` }}
          />
        </div>
      </section>

      <section aria-labelledby="outcome" className="flex flex-col gap-3">
        <h2 id="outcome" className="sr-only">
          Outcome
        </h2>
        <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
          <Stat
            label="Created"
            hint="new leads"
            value={progress.createdCount}
            tone="text-positive"
          />
          <Stat
            label="Duplicates"
            hint="already had them"
            value={progress.duplicateCount}
            tone="text-muted-foreground"
          />
          <Stat
            label="Suppressed"
            hint="not contactable"
            value={progress.suppressedCount}
            tone={progress.suppressedCount > 0 ? "text-warning" : "text-muted-foreground"}
          />
          <Stat
            label="Rejected"
            hint="unusable rows"
            value={progress.errorCount}
            tone={progress.errorCount > 0 ? "text-destructive" : "text-muted-foreground"}
          />
        </dl>
      </section>

      {pollError ? (
        <Alert variant="warning">
          <AlertTitle>Progress updates stopped</AlertTitle>
          <AlertDescription>
            {pollError} The import itself keeps running — reload this page to check on it.
          </AlertDescription>
        </Alert>
      ) : null}

      {progress.status === "failed" ? (
        <Alert variant="destructive">
          <AlertTitle>The import stopped before it finished</AlertTitle>
          <AlertDescription>
            Everything counted above was saved. Download the report to see how far it got,
            then re-upload the file — leads already created will come back as duplicates
            rather than being written twice.
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="flex flex-wrap items-center gap-3">
        {progress.errorReportUrl ? (
          <Button
            variant="outline"
            nativeButton={false}
            render={<a href={progress.errorReportUrl} download />}
          >
            Download the report
          </Button>
        ) : null}
        {done ? (
          <Button
            variant="ghost"
            nativeButton={false}
            render={<Link href="/leads/import" />}
          >
            Import another file
          </Button>
        ) : null}
      </div>

      {/* Keyed on the report rather than the counters: a row can import and
          still be worth a look — a possible duplicate is not counted anywhere
          above, so "cleanly" is only true when the report is empty. */}
      {done && !progress.errorReportUrl ? (
        <p className="text-xs text-muted-foreground">Every row imported cleanly.</p>
      ) : null}
    </div>
  );
}

function Stat({
  label,
  hint,
  value,
  tone,
}: {
  label: string;
  hint: string;
  value: number;
  tone: string;
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-0.5 border-l border-border pl-3">
      <dd className={`font-mono text-2xl tabular-nums ${tone}`}>{value}</dd>
      <dt className="text-xs font-medium">{label}</dt>
      <dd className="text-xs text-muted-foreground">{hint}</dd>
    </div>
  );
}
