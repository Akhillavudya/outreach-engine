"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { StageChip } from "@/app/leads/chips";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  regenerateBriefAction,
  setMeetingOutcomeAction,
} from "@/server/meetings/actions";

/**
 * The meetings list — `PLAN.md` §7's console, not a calendar.
 *
 * There is deliberately no month grid here. The operator already has a calendar
 * and it is Google's; rebuilding a worse one inside this app would compete with
 * the tool they actually keep open. What this screen has that a calendar cannot
 * is the *context*: who this person is, what stage they are at, and the brief.
 *
 * Every automated conclusion is overridable inline (§7), and the buttons are
 * plain words rather than icons because "no-show" is a judgement about a person
 * and should never be a glyph the operator might mis-click.
 */

export interface MeetingView {
  id: string;
  leadId: string;
  title: string | null;
  startAt: Date;
  endAt: Date;
  status: string;
  attendeeEmail: string | null;
  brief: string | null;
  leadName: string;
  leadStage: string;
  companyName: string | null;
}

type Tab = "upcoming" | "past";

const STATUS_STYLE: Record<string, { tone: string; glyph: string }> = {
  scheduled: { tone: "text-positive", glyph: "●" },
  rescheduled: { tone: "text-primary", glyph: "⇄" },
  completed: { tone: "text-foreground", glyph: "✓" },
  cancelled: { tone: "text-muted-foreground", glyph: "×" },
  no_show: { tone: "text-warning", glyph: "∅" },
};

export function MeetingList({
  upcoming,
  past,
}: {
  upcoming: MeetingView[];
  past: MeetingView[];
}): React.JSX.Element {
  const [tab, setTab] = useState<Tab>("upcoming");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const router = useRouter();

  const shown = tab === "upcoming" ? upcoming : past;

  function record(meetingId: string, outcome: "completed" | "no_show" | "cancelled"): void {
    setError(null);
    setNotice(null);

    startTransition(async () => {
      const result = await setMeetingOutcomeAction({ meetingId, outcome });
      if (result.ok) {
        setNotice("Recorded.");
        router.refresh();
      } else {
        setError(result.error);
      }
    });
  }

  function rewriteBrief(meetingId: string): void {
    setError(null);
    setNotice(null);

    startTransition(async () => {
      const result = await regenerateBriefAction({ meetingId });
      if (result.ok) {
        setNotice("Writing the brief — refresh in a moment.");
        router.refresh();
      } else {
        setError(result.error);
      }
    });
  }

  return (
    <div className="flex flex-col gap-3">
      <div
        role="tablist"
        aria-label="Meetings"
        className="flex flex-wrap items-center gap-1 border-b border-border pb-2"
      >
        {(
          [
            { id: "upcoming" as const, label: "Upcoming", count: upcoming.length },
            { id: "past" as const, label: "Past", count: past.length },
          ]
        ).map((entry) => (
          <button
            key={entry.id}
            type="button"
            role="tab"
            aria-selected={tab === entry.id}
            onClick={() => setTab(entry.id)}
            className={cn(
              "rounded-md px-2 py-1 text-xs transition-colors",
              tab === entry.id
                ? "bg-secondary text-secondary-foreground"
                : "text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
          >
            {entry.label} <span className="font-mono tabular-nums">{entry.count}</span>
          </button>
        ))}
      </div>

      {notice ? (
        <p role="status" className="text-xs text-positive">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      {shown.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border px-6 py-12 text-center text-sm text-muted-foreground">
          {tab === "upcoming"
            ? "Nothing booked yet. Put {{bookingLink}} in a follow-up step and the bookings land here."
            : "No past meetings."}
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {shown.map((meeting) => (
            <MeetingRow
              key={meeting.id}
              meeting={meeting}
              busy={pending}
              onRecord={(outcome) => record(meeting.id, outcome)}
              onRewrite={() => rewriteBrief(meeting.id)}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function MeetingRow({
  meeting,
  busy,
  onRecord,
  onRewrite,
}: {
  meeting: MeetingView;
  busy: boolean;
  onRecord: (outcome: "completed" | "no_show" | "cancelled") => void;
  onRewrite: () => void;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const style = STATUS_STYLE[meeting.status] ?? STATUS_STYLE["scheduled"];
  const live = meeting.status === "scheduled" || meeting.status === "rescheduled";

  return (
    <li className="rounded-lg border border-border bg-card px-4 py-3">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span
          aria-hidden="true"
          className={cn("font-mono text-xs", style?.tone ?? "text-foreground")}
        >
          {style?.glyph ?? "●"}
        </span>

        <time
          dateTime={meeting.startAt.toISOString()}
          className="font-mono text-xs tabular-nums text-foreground"
        >
          {formatWhen(meeting.startAt, meeting.endAt)}
        </time>

        <Link
          href={`/leads?lead=${meeting.leadId}`}
          className="text-sm font-medium text-foreground underline-offset-2 hover:underline"
        >
          {meeting.leadName}
        </Link>

        {meeting.companyName ? (
          <span className="text-xs text-muted-foreground">{meeting.companyName}</span>
        ) : null}

        <StageChip stage={meeting.leadStage} />

        <span className="text-xs text-muted-foreground">
          {meeting.status.replace(/_/g, " ")}
        </span>

        {meeting.title ? (
          <span className="text-xs text-muted-foreground">· {meeting.title}</span>
        ) : null}
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          {open ? "Hide brief" : meeting.brief ? "Read the brief" : "No brief yet"}
        </Button>

        {live ? (
          <>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => onRecord("completed")}
            >
              Mark held
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => onRecord("no_show")}
            >
              No-show
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => onRecord("cancelled")}
            >
              Cancelled
            </Button>
          </>
        ) : null}

        {meeting.attendeeEmail ? (
          <span className="ml-auto font-mono text-xs text-muted-foreground">
            {meeting.attendeeEmail}
          </span>
        ) : null}
      </div>

      {open ? (
        <div className="mt-3 border-t border-border pt-3">
          {meeting.brief ? (
            <p className="max-w-prose text-sm whitespace-pre-wrap text-foreground">
              {meeting.brief}
            </p>
          ) : (
            <p className="max-w-prose text-sm text-muted-foreground">
              The brief is written automatically a day before the call. Write it now if
              you need it sooner.
            </p>
          )}

          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="mt-2"
            disabled={busy}
            onClick={onRewrite}
          >
            {meeting.brief ? "Write it again" : "Write it now"}
          </Button>
        </div>
      ) : null}
    </li>
  );
}

/**
 * `Mon 4 Aug · 14:30–15:00`, in the viewer's own zone.
 *
 * Rendered on the client on purpose: a meeting time shown in UTC, or in the
 * server's zone, is the single most dangerous piece of wrong information this
 * screen could carry.
 */
function formatWhen(startAt: Date, endAt: Date): string {
  const day = startAt.toLocaleDateString(undefined, {
    weekday: "short",
    day: "numeric",
    month: "short",
  });
  const time = (value: Date): string =>
    value.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

  return `${day} · ${time(startAt)}–${time(endAt)}`;
}
