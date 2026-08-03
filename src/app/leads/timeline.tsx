"use client";

import type { TimelineEntry } from "@/server/leads/query";

import { cn } from "@/lib/utils";
import { TimeAgo } from "./chips";

/**
 * The merged activity timeline — `PLAN.md` §7's signature element.
 *
 * "A single vertical activity timeline that merges every message, open, reply,
 * task and stage change into one chronological column. One screen answers
 * 'what is going on with this person' completely. Build this well and the rest
 * of the app can be quiet."
 *
 * Taking "build this well" seriously means two decisions that look like
 * restraint and are the point:
 *
 * - **One column, one rail.** No cards, no alternating sides, no per-kind
 *   background colours. The eye follows a single line down the page and the
 *   only thing that varies along it is the glyph, so a reply stands out
 *   because it is a different shape, not because it is in a box.
 * - **The prospect's words are the largest text.** Everything the system did
 *   is secondary to what the person said back. A reply renders its snippet at
 *   full size; a delivery event renders as one muted line.
 */

/**
 * Glyph, tone and label per entry kind. §7: never colour alone.
 *
 * The glyph column is fixed-width and monospaced so the rail stays straight —
 * a timeline whose left edge wobbles is much harder to scan than one that does
 * not, and this is the screen the operator scans most.
 */
const STYLE: Record<string, { glyph: string; tone: string }> = {
  activity: { glyph: "·", tone: "text-muted-foreground" },
  message: { glyph: "→", tone: "text-primary" },
  reply: { glyph: "↩", tone: "text-positive" },
  email_event: { glyph: "◔", tone: "text-muted-foreground" },
  meeting: { glyph: "◆", tone: "text-positive" },
  task: { glyph: "▸", tone: "text-warning" },
};

/** Statuses that mean something went wrong, and must not read as neutral. */
const BAD_STATUS = new Set([
  "failed",
  "bounced",
  "skipped",
  "cancelled",
  "no_show",
  "not_interested",
  "unsubscribe_request",
  "kill_switch",
  "do_not_contact",
  "suppressed",
  "daily_cap",
  "warmup_cap",
  "outside_window",
  "no_email",
  "low_confidence",
  "mailbox_unhealthy",
]);

export function Timeline({ entries }: { entries: TimelineEntry[] }): React.JSX.Element {
  if (entries.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        Nothing has happened yet. Activity appears here as this lead is contacted, opens a
        message, or replies.
      </p>
    );
  }

  return (
    <ol className="flex flex-col">
      {entries.map((entry) => {
        const style = STYLE[entry.kind] ?? STYLE["activity"]!;
        const bad = entry.status ? BAD_STATUS.has(entry.status) : false;

        return (
          <li key={`${entry.kind}:${entry.id}`} className="flex gap-3">
            {/* The rail. `aria-hidden` because the glyph repeats what the
                entry's own text already says — a screen reader announcing
                "right arrow" before every sent message is noise. */}
            <div aria-hidden="true" className="flex w-4 shrink-0 flex-col items-center">
              <span className={cn("font-mono text-xs leading-6", style.tone)}>
                {style.glyph}
              </span>
              <span className="w-px flex-1 bg-border" />
            </div>

            <div className="flex min-w-0 flex-1 flex-col gap-1 pb-5">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <span
                  className={cn(
                    "text-sm",
                    entry.kind === "reply" ? "font-medium" : "font-normal",
                  )}
                >
                  {entry.title}
                </span>
                {entry.status ? (
                  <span
                    className={cn(
                      "font-mono text-[0.7rem] uppercase",
                      bad ? "text-destructive" : "text-muted-foreground",
                    )}
                  >
                    {/* The glyph carries the same meaning as the colour, so a
                        failure is still a failure in greyscale. */}
                    {bad ? "! " : ""}
                    {entry.status.replace(/_/g, " ")}
                  </span>
                ) : null}
                <span className="ml-auto shrink-0 text-muted-foreground">
                  <TimeAgo value={entry.occurredAt} />
                </span>
              </div>

              {entry.detail ? (
                <p
                  className={cn(
                    "break-words whitespace-pre-wrap",
                    entry.kind === "reply"
                      ? "border-l-2 border-positive/40 pl-3 text-sm"
                      : "text-xs text-muted-foreground",
                  )}
                >
                  {entry.detail}
                </p>
              ) : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
