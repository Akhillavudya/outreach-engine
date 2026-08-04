"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { enrollmentAction } from "@/server/campaigns/actions";
import type { EnrolledLead } from "@/server/db/queries/campaigns";

/**
 * Who is in this campaign, and where each of them has got to.
 *
 * `nextRunAt` is the column the operator actually reads: it is the system
 * saying, in advance, what it is about to do. §7 asks for every automated
 * decision to be visible, and this is that promise for the scheduler.
 */

const STATUS_STYLE: Record<EnrolledLead["status"], { glyph: string; className: string }> =
  {
    active: { glyph: "●", className: "text-primary" },
    paused: { glyph: "⏸", className: "text-amber-600 dark:text-amber-500" },
    completed: { glyph: "✓", className: "text-muted-foreground" },
    stopped_replied: { glyph: "↩", className: "text-emerald-600 dark:text-emerald-500" },
    stopped_bounced: { glyph: "✕", className: "text-destructive" },
    stopped_unsubscribed: { glyph: "⊘", className: "text-destructive" },
    stopped_manual: { glyph: "■", className: "text-muted-foreground" },
  };

export function EnrolledList({
  rows,
  total,
  pageIndex,
  pageSize,
  campaignId,
}: {
  rows: EnrolledLead[];
  total: number;
  pageIndex: number;
  pageSize: number;
  campaignId: string;
}): React.JSX.Element {
  const headingId = useId();
  const [error, setError] = useState<string | null>(null);

  const from = total === 0 ? 0 : pageIndex * pageSize + 1;
  const to = Math.min(total, (pageIndex + 1) * pageSize);

  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-3 rounded-lg border border-border p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id={headingId} className="text-sm font-semibold">
          Enrolled
        </h2>
        <span className="font-mono text-xs text-muted-foreground">
          {total === 0 ? "none" : `${from}–${to} of ${total}`}
        </span>
      </div>

      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          Nobody is enrolled yet. Select leads in the grid and enrol them, or press{" "}
          <kbd className="rounded border border-border px-1 font-mono text-xs">e</kbd> on
          a row.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[48rem] border-collapse text-sm">
            <caption className="sr-only">Leads enrolled in this campaign</caption>
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted-foreground">
                <th scope="col" className="px-2 py-1.5 font-medium">
                  Lead
                </th>
                <th scope="col" className="px-2 py-1.5 font-medium">
                  Status
                </th>
                <th scope="col" className="px-2 py-1.5 text-right font-medium">
                  Step
                </th>
                <th scope="col" className="px-2 py-1.5 font-medium">
                  Next run
                </th>
                <th scope="col" className="px-2 py-1.5 font-medium">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <EnrolledRow key={row.enrollmentId} row={row} onError={setError} />
              ))}
            </tbody>
          </table>
        </div>
      )}

      {total > pageSize ? (
        <nav aria-label="Pages" className="flex items-center gap-3 text-xs">
          {pageIndex > 0 ? (
            <Link
              href={`/campaigns/${campaignId}?page=${pageIndex - 1}`}
              className="font-mono text-primary underline-offset-4 hover:underline"
            >
              ← previous
            </Link>
          ) : null}
          {to < total ? (
            <Link
              href={`/campaigns/${campaignId}?page=${pageIndex + 1}`}
              className="font-mono text-primary underline-offset-4 hover:underline"
            >
              next →
            </Link>
          ) : null}
        </nav>
      ) : null}
    </section>
  );
}

function EnrolledRow({
  row,
  onError,
}: {
  row: EnrolledLead;
  onError: (message: string | null) => void;
}): React.JSX.Element {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [confirmStop, setConfirmStop] = useState(false);

  const style = STATUS_STYLE[row.status];
  const name = [row.firstName, row.lastName].filter(Boolean).join(" ") || "Unnamed";

  function act(action: "pause" | "resume" | "stop"): void {
    onError(null);
    if (action === "stop" && !confirmStop) {
      setConfirmStop(true);
      return;
    }

    startTransition(async () => {
      const result = await enrollmentAction({ enrollmentId: row.enrollmentId, action });
      setConfirmStop(false);
      if (!result.ok) {
        onError(result.error);
        return;
      }
      router.refresh();
    });
  }

  return (
    <tr className="border-b border-border/60 last:border-0">
      <th scope="row" className="px-2 py-1.5 text-left font-normal">
        <Link
          href={`/leads?lead=${row.leadId}`}
          className="underline-offset-4 hover:underline"
        >
          {name}
        </Link>
        {row.companyName ? (
          <span className="text-muted-foreground"> · {row.companyName}</span>
        ) : null}
      </th>

      <td className={`px-2 py-1.5 text-xs ${style.className}`}>
        <span aria-hidden="true" className="font-mono">
          {style.glyph}
        </span>{" "}
        {row.status.replace("stopped_", "stopped — ")}
      </td>

      <td className="px-2 py-1.5 text-right font-mono tabular-nums">
        {row.currentStep + 1}
      </td>

      <td className="px-2 py-1.5 font-mono text-xs">
        {row.nextRunAt ? (
          <time
            dateTime={row.nextRunAt.toISOString()}
            title={row.nextRunAt.toISOString()}
          >
            {relative(row.nextRunAt)}
          </time>
        ) : (
          <span className="text-muted-foreground">—</span>
        )}
      </td>

      <td className="px-2 py-1.5">
        <div className="flex justify-end gap-1">
          {row.status === "active" ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={pending}
              onClick={() => act("pause")}
            >
              Pause
            </Button>
          ) : null}
          {row.status === "paused" ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={pending}
              onClick={() => act("resume")}
            >
              Resume
            </Button>
          ) : null}
          {row.status === "active" || row.status === "paused" ? (
            <Button
              type="button"
              size="sm"
              variant={confirmStop ? "destructive" : "ghost"}
              disabled={pending}
              onClick={() => act("stop")}
            >
              {confirmStop ? "Confirm stop" : "Stop"}
            </Button>
          ) : null}
        </div>
      </td>
    </tr>
  );
}

/** "in 3 days" / "2 hours ago", with the exact instant in the title attribute. */
function relative(when: Date): string {
  const diff = when.getTime() - Date.now();
  const abs = Math.abs(diff);
  const units: [number, Intl.RelativeTimeFormatUnit][] = [
    [86_400_000, "day"],
    [3_600_000, "hour"],
    [60_000, "minute"],
  ];

  const formatter = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  for (const [ms, unit] of units) {
    if (abs >= ms) return formatter.format(Math.round(diff / ms), unit);
  }
  return "now";
}
