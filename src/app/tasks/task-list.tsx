"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useId, useMemo, useState, useTransition } from "react";

import { Button, buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  completeTaskAction,
  markManualSentAction,
  skipStepAction,
} from "@/server/campaigns/actions";
import type { DeepLink } from "@/server/campaigns/deeplink";

/**
 * The task queue, grouped by what the operator has to do.
 *
 * Grouped rather than sorted because the actions differ: a LinkedIn task is
 * copy-open-log, a review task is a link to Drafts, a context task is a link to
 * the lead. Interleaving them would make the operator re-read the verb on every
 * row.
 *
 * Manual sends come first. They are the tasks with no fallback — an unread
 * review draft still sits in Drafts, but a LinkedIn message nobody sends is a
 * touch that silently never happened.
 */

export interface TaskView {
  taskId: string;
  type: string;
  title: string;
  dueAt: Date | null;
  leadId: string | null;
  leadName: string;
  companyName: string | null;
  messageId: string | null;
  channel: "email" | "linkedin_manual" | "whatsapp_manual" | null;
  subject: string | null;
  bodyText: string | null;
  messageStatus: "draft" | "queued" | "scheduled" | "sent" | "failed" | "skipped" | null;
  campaignId: string | null;
  campaignName: string | null;
  stepIndex: number | null;
  /** Resolved on the server; `null` for task types that have no link. */
  deepLink: DeepLink | null;
}

interface Group {
  type: string;
  heading: string;
  blurb: string;
}

const GROUPS: Group[] = [
  {
    type: "send_linkedin",
    heading: "Send on LinkedIn",
    blurb:
      "Copy the message, open the conversation, send it, then log it. The next step in the sequence is scheduled from the moment you log it — not before.",
  },
  {
    type: "send_whatsapp",
    heading: "Send on WhatsApp",
    blurb:
      "The link opens a chat with the message already typed. You still press send in WhatsApp, then log it here.",
  },
  {
    type: "review_draft",
    heading: "Read before it goes out",
    blurb: "These are waiting in Drafts, under Sequences.",
  },
  {
    type: "add_context",
    heading: "Needs something specific",
    blurb:
      "There was not enough about this business to write anything worth reading. Add one real detail on the lead and the step will be rewritten.",
  },
  {
    type: "sequence_paused",
    heading: "Sequences that stopped",
    blurb:
      "Something went wrong mid-sequence. These do not resume on their own — open the campaign, fix the cause, then resume the lead.",
  },
];

const MANUAL_TYPES = new Set(["send_linkedin", "send_whatsapp"]);

export function TaskList({ tasks }: { tasks: TaskView[] }): React.JSX.Element {
  const known = useMemo(() => new Set(GROUPS.map((group) => group.type)), []);

  const sections = useMemo(() => {
    const rest = tasks.filter((task) => !known.has(task.type));
    const grouped = GROUPS.map((group) => ({
      group,
      rows: tasks.filter((task) => task.type === group.type),
    })).filter((section) => section.rows.length > 0);

    if (rest.length > 0) {
      grouped.push({
        group: {
          type: "other",
          heading: "Everything else",
          blurb: "Tasks that are not part of a sequence.",
        },
        rows: rest,
      });
    }
    return grouped;
  }, [tasks, known]);

  if (tasks.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-border px-6 py-16 text-center">
        <p className="text-sm text-muted-foreground">
          Nothing waiting on you. Manual LinkedIn and WhatsApp steps land here when a
          sequence reaches them.
        </p>
        <Link
          href="/campaigns"
          className="mt-3 inline-block font-mono text-xs text-primary underline-offset-4 hover:underline"
        >
          Go to campaigns →
        </Link>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      {sections.map(({ group, rows }) => (
        <TaskGroup key={group.type} group={group} rows={rows} />
      ))}
    </div>
  );
}

function TaskGroup({
  group,
  rows,
}: {
  group: Group;
  rows: TaskView[];
}): React.JSX.Element {
  const headingId = useId();
  const manual = MANUAL_TYPES.has(group.type);

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <div className="flex flex-col gap-0.5">
        <h2 id={headingId} className="flex items-baseline gap-2 text-sm font-semibold">
          {group.heading}
          <span className="font-mono text-xs font-normal text-muted-foreground">
            {rows.length}
          </span>
        </h2>
        <p className="max-w-prose text-xs text-muted-foreground">{group.blurb}</p>
      </div>

      <ul className="flex flex-col gap-3">
        {rows.map((task) => (
          <li key={task.taskId}>
            {manual ? <ManualTask task={task} /> : <SimpleTask task={task} />}
          </li>
        ))}
      </ul>
    </section>
  );
}

/* -------------------------------------------------------------------------
 * Manual-assist: the message, a copy button, a deep link, and a log button
 * ---------------------------------------------------------------------- */

function ManualTask({ task }: { task: TaskView }): React.JSX.Element {
  const router = useRouter();
  const bodyId = useId();
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmSkip, setConfirmSkip] = useState(false);
  const [pending, startTransition] = useTransition();

  const body = task.bodyText ?? "";
  const channelName = task.type === "send_linkedin" ? "LinkedIn" : "WhatsApp";
  const { messageId } = task;

  async function copy(): Promise<void> {
    setError(null);
    try {
      await navigator.clipboard.writeText(body);
      setStatus("Copied to the clipboard.");
    } catch {
      // Denied permission, or an insecure origin. Say what to do instead
      // rather than failing silently — the text is on screen and selectable.
      setError("Could not reach the clipboard. Select the message above and copy it.");
    }
  }

  function run(
    action: () => Promise<
      { ok: true; data: { message: string } } | { ok: false; error: string }
    >,
  ): void {
    setStatus(null);
    setError(null);
    startTransition(async () => {
      const result = await action();
      setConfirmSkip(false);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setStatus(result.data.message);
      router.refresh();
    });
  }

  return (
    <article className="flex flex-col gap-3 rounded-lg border border-border p-4">
      <TaskHeader task={task} />

      {body.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          This step has no text yet. It is still being written — reload in a moment.
        </p>
      ) : (
        <>
          {task.subject ? (
            <p className="text-xs">
              <span className="font-mono text-muted-foreground">subject:</span>{" "}
              {task.subject}
            </p>
          ) : null}
          <pre
            id={bodyId}
            className="max-h-80 overflow-auto rounded-md bg-muted px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap"
          >
            {body}
          </pre>
        </>
      )}

      {task.deepLink && !task.deepLink.ok ? (
        <p className="rounded-md border border-border bg-muted/50 px-3 py-2 text-xs">
          <span aria-hidden="true">▲</span> {task.deepLink.reason}
          {task.leadId ? (
            <>
              {" "}
              <Link
                href={`/leads?lead=${task.leadId}`}
                className="text-primary underline-offset-4 hover:underline"
              >
                Open the lead
              </Link>
              .
            </>
          ) : null}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={body.length === 0}
          onClick={copy}
        >
          Copy message
        </Button>

        {task.deepLink?.ok ? (
          <a
            href={task.deepLink.url}
            target="_blank"
            rel="noopener noreferrer"
            className={cn(buttonVariants({ variant: "outline" }))}
          >
            Open {channelName} ↗
          </a>
        ) : null}

        {messageId ? (
          <>
            <Button
              type="button"
              disabled={pending}
              onClick={() => run(() => markManualSentAction({ messageId }))}
            >
              Mark as sent
            </Button>
            <Button
              type="button"
              variant={confirmSkip ? "destructive" : "ghost"}
              disabled={pending}
              onClick={() => {
                if (!confirmSkip) {
                  setConfirmSkip(true);
                  return;
                }
                run(() => skipStepAction({ messageId }));
              }}
            >
              {confirmSkip ? "Confirm skip" : "Skip this step"}
            </Button>
          </>
        ) : (
          <Button
            type="button"
            variant="outline"
            disabled={pending}
            onClick={() => run(() => completeTaskAction({ taskId: task.taskId }))}
          >
            Done
          </Button>
        )}
      </div>

      {confirmSkip ? (
        <p role="alert" className="text-xs text-muted-foreground">
          Skipping means this message is never sent. The sequence carries on — the next
          step is scheduled from now.
        </p>
      ) : null}

      <div aria-live="polite" className="min-h-4">
        {status ? <p className="text-xs text-muted-foreground">{status}</p> : null}
        {error ? (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </div>
    </article>
  );
}

/* -------------------------------------------------------------------------
 * Everything else: a line, a link to where it gets done, and Done
 * ---------------------------------------------------------------------- */

function SimpleTask({ task }: { task: TaskView }): React.JSX.Element {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const destination = whereItGetsDone(task);

  function complete(): void {
    setError(null);
    startTransition(async () => {
      const result = await completeTaskAction({ taskId: task.taskId });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      router.refresh();
    });
  }

  return (
    <article className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border px-3 py-2">
      <div className="min-w-0 flex-1">
        <TaskHeader task={task} />
        <p className="mt-0.5 text-sm">{task.title}</p>
      </div>

      <div className="flex items-center gap-2">
        {destination ? (
          <Link
            href={destination.href}
            className={cn(buttonVariants({ variant: "outline", size: "sm" }))}
          >
            {destination.label}
          </Link>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={pending}
          onClick={complete}
        >
          Done
        </Button>
      </div>

      {error ? (
        <p role="alert" className="w-full text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </article>
  );
}

function whereItGetsDone(task: TaskView): { href: string; label: string } | null {
  if (task.type === "review_draft") return { href: "/drafts", label: "Open Drafts" };
  if (task.leadId) return { href: `/leads?lead=${task.leadId}`, label: "Open lead" };
  if (task.campaignId) {
    return { href: `/campaigns/${task.campaignId}`, label: "Open campaign" };
  }
  return null;
}

/** Who this is about, which campaign it came from, and when it was due. */
function TaskHeader({ task }: { task: TaskView }): React.JSX.Element {
  const context = [
    task.companyName,
    task.campaignName,
    task.stepIndex === null ? null : `step ${task.stepIndex + 1}`,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
      {task.leadId ? (
        <Link
          href={`/leads?lead=${task.leadId}`}
          className="text-sm font-medium underline-offset-4 hover:underline"
        >
          {task.leadName}
        </Link>
      ) : (
        <span className="text-sm font-medium">{task.leadName}</span>
      )}
      {context ? (
        <span className="font-mono text-xs text-muted-foreground">{context}</span>
      ) : null}
      {task.dueAt ? (
        <time
          dateTime={task.dueAt.toISOString()}
          title={task.dueAt.toISOString()}
          className="font-mono text-xs text-muted-foreground"
        >
          due {relative(task.dueAt)}
        </time>
      ) : null}
    </div>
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
