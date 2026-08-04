"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState, useTransition } from "react";

import { StageChip, TimeAgo } from "@/app/leads/chips";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuNote,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import type { ReplyIntent } from "@/server/db/enums";
import type { InboxReply } from "@/server/db/queries/inbox";
import { correctReplyIntentAction } from "@/server/inbox/actions";
import { CONFIDENCE_FLOOR } from "@/server/inbox/intents";

/**
 * `PLAN.md` §8 Phase 7's inbox: "replies grouped by intent, with the AI's
 * classification visible and correctable".
 *
 * ## Why the groups are these four
 *
 * The nine intents in §4 are the right vocabulary for the *classifier* and far
 * too many tabs for a person. They collapse here into the four decisions an
 * operator actually makes on a Monday morning — reply now, diarise, read and
 * judge, ignore — with the precise label still shown on every row. §7's
 * analytics ordering encodes the same priority: what matters is the positive
 * replies, and everything else is diagnostic.
 *
 * ## The classification is shown, not hidden
 *
 * Every row carries the model's label, its confidence and its one-sentence
 * reasoning inline. An operator who cannot see why a reply was filed under
 * "not interested" has no way to know the classifier is drifting, and §8 makes
 * corrections a training signal — which only works if the thing being corrected
 * is legible.
 */

type Group = "attention" | "later" | "read" | "noise";

const GROUPS: { id: Group; label: string; hint: string; intents: ReplyIntent[] }[] = [
  {
    id: "attention",
    label: "Wants to talk",
    hint: "Answer these first. This is the number the whole system is for.",
    intents: ["positive"],
  },
  {
    id: "later",
    label: "Not now",
    hint: "Real interest, wrong timing. Each one has a task waiting.",
    intents: ["interested_later"],
  },
  {
    id: "read",
    label: "Needs a read",
    hint: "A person wrote back and it needs your judgement.",
    intents: ["neutral", "objection", "wrong_person"],
  },
  {
    id: "noise",
    label: "Closed and automatic",
    hint: "No, removed, out of office, machines. Nothing to do.",
    intents: ["not_interested", "unsubscribe_request", "out_of_office", "auto_reply"],
  },
];

/** Label, glyph and tone per intent — §7: never colour alone. */
const INTENT_STYLE: Record<ReplyIntent, { tone: string; glyph: string }> = {
  positive: { tone: "text-positive", glyph: "★" },
  interested_later: { tone: "text-primary", glyph: "⏱" },
  neutral: { tone: "text-foreground", glyph: "·" },
  objection: { tone: "text-warning", glyph: "?" },
  not_interested: { tone: "text-muted-foreground", glyph: "×" },
  wrong_person: { tone: "text-warning", glyph: "⇄" },
  unsubscribe_request: { tone: "text-suppressed", glyph: "⊘" },
  out_of_office: { tone: "text-muted-foreground", glyph: "◐" },
  auto_reply: { tone: "text-muted-foreground", glyph: "⚙" },
};

const ALL_INTENTS = Object.keys(INTENT_STYLE) as ReplyIntent[];

function label(intent: ReplyIntent | null): string {
  return intent ? intent.replace(/_/g, " ") : "unclassified";
}

function groupOf(intent: string | null): Group {
  // An unclassified reply is a human message nobody has read yet, so it belongs
  // with the ones that need a read rather than hidden in the noise tab.
  if (!intent) return "read";
  const found = GROUPS.find((group) => group.intents.includes(intent as ReplyIntent));
  return found?.id ?? "read";
}

export function InboxList({ replies }: { replies: InboxReply[] }): React.JSX.Element {
  const [group, setGroup] = useState<Group>("attention");
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const router = useRouter();

  const counts = useMemo(() => {
    const tally: Record<Group, number> = { attention: 0, later: 0, read: 0, noise: 0 };
    for (const reply of replies) tally[groupOf(reply.intent)] += 1;
    return tally;
  }, [replies]);

  const shown = useMemo(
    () => replies.filter((reply) => groupOf(reply.intent) === group),
    [replies, group],
  );

  function correct(replyId: string, intent: ReplyIntent): void {
    setNotice(null);
    setError(null);

    startTransition(async () => {
      const result = await correctReplyIntentAction({ replyId, intent });
      if (result.ok) {
        setNotice(result.data.summary);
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
        aria-label="Replies by intent"
        className="flex flex-wrap items-center gap-1 border-b border-border pb-2"
      >
        {GROUPS.map((entry) => (
          <button
            key={entry.id}
            type="button"
            role="tab"
            aria-selected={group === entry.id}
            onClick={() => setGroup(entry.id)}
            className={cn(
              "rounded-md px-2 py-1 text-xs transition-colors",
              group === entry.id
                ? "bg-secondary text-secondary-foreground"
                : "text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
          >
            {entry.label}{" "}
            <span className="font-mono tabular-nums">{counts[entry.id]}</span>
          </button>
        ))}
      </div>

      <p className="text-xs text-muted-foreground">
        {GROUPS.find((entry) => entry.id === group)?.hint}
      </p>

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
          Nothing here.
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {shown.map((reply) => (
            <ReplyRow
              key={reply.id}
              reply={reply}
              busy={pending}
              onCorrect={(intent) => correct(reply.id, intent)}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function ReplyRow({
  reply,
  busy,
  onCorrect,
}: {
  reply: InboxReply;
  busy: boolean;
  onCorrect: (intent: ReplyIntent) => void;
}): React.JSX.Element {
  const intent = (reply.intent ?? null) as ReplyIntent | null;
  const style = intent
    ? INTENT_STYLE[intent]
    : { tone: "text-muted-foreground", glyph: "…" };
  const confidence = reply.confidence === null ? null : Number(reply.confidence);
  // Below the floor the classifier hedged and a task was raised, so the row
  // should say so. The constant is imported rather than repeated — a threshold
  // that disagreed with the server's would make the badge a lie.
  const unsure = confidence !== null && confidence < CONFIDENCE_FLOOR;

  return (
    <li className="rounded-lg border border-border bg-card px-3 py-2.5">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <Link
          href={`/leads?lead=${reply.leadId}`}
          className="text-sm font-medium underline-offset-4 hover:underline"
        >
          {reply.leadName ?? reply.fromEmail}
        </Link>

        {reply.companyName ? (
          <span className="text-xs text-muted-foreground">{reply.companyName}</span>
        ) : null}

        <span className="font-mono text-xs text-muted-foreground">{reply.fromEmail}</span>

        <span className="ml-auto flex items-center gap-3">
          <StageChip stage={reply.leadStage} />
          <TimeAgo value={reply.receivedAt} />
        </span>
      </div>

      {reply.subject ? (
        <p className="mt-1 truncate text-xs text-muted-foreground">{reply.subject}</p>
      ) : null}

      <p className="mt-1.5 line-clamp-3 text-sm whitespace-pre-line">
        {reply.snippet ?? reply.bodyText ?? "(no text)"}
      </p>

      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-border pt-2">
        <span className={cn("inline-flex items-center gap-1.5 text-xs", style.tone)}>
          <span aria-hidden="true" className="inline-block w-3.5 text-center font-mono">
            {style.glyph}
          </span>
          {label(intent)}
        </span>

        {confidence !== null ? (
          <span
            className={cn(
              "font-mono text-xs tabular-nums",
              unsure ? "text-warning" : "text-muted-foreground",
            )}
            title={
              unsure
                ? "The classifier was not confident. A task was raised to confirm it, and nothing beyond stopping the sequence was decided on its word."
                : "How confident the classifier was."
            }
          >
            {Math.round(confidence * 100)}%
          </span>
        ) : null}

        {reply.corrected ? (
          <span className="text-xs text-muted-foreground" title="You changed this label.">
            corrected
          </span>
        ) : null}

        {reply.campaignName ? (
          <span className="text-xs text-muted-foreground">{reply.campaignName}</span>
        ) : null}

        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button variant="outline" size="sm" className="ml-auto" disabled={busy}>
                Change label
              </Button>
            }
          />
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuGroup>
              <DropdownMenuLabel>What did they mean?</DropdownMenuLabel>
              {ALL_INTENTS.map((option) => (
                <DropdownMenuItem
                  key={option}
                  disabled={option === intent}
                  onClick={() => onCorrect(option)}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "w-3.5 text-center font-mono",
                      INTENT_STYLE[option].tone,
                    )}
                  >
                    {INTENT_STYLE[option].glyph}
                  </span>
                  {label(option)}
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuNote className="max-w-56">
              The correction is applied, not just recorded — marking a reply as an
              unsubscribe request suppresses the address. A stopped sequence never
              restarts; re-enrol the lead if you want it running again.
            </DropdownMenuNote>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {reply.reasoning ? (
        <p className="mt-1.5 text-xs text-muted-foreground italic">{reply.reasoning}</p>
      ) : null}
    </li>
  );
}
