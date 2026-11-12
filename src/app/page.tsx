import {
  CheckCircle2,
  CircleAlert,
  CircleDashed,
  FileText,
  Inbox,
  ListChecks,
  Megaphone,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { redirect } from "next/navigation";

import { ConsoleShell } from "@/components/console-shell";
import { cn } from "@/lib/utils";
import { getSession } from "@/server/auth";
import {
  listCampaigns,
  listOpenTasks,
  listPendingApprovals,
} from "@/server/db/queries/campaigns";
import { listDrafts } from "@/server/db/queries/generations";
import { listInboxReplies, type InboxReply } from "@/server/db/queries/inbox";
import { sendCountForDate } from "@/server/db/queries/sending";
import { latestHeartbeat } from "@/server/db/queries/worker";
import { getWorkspaceSendingContext } from "@/server/db/queries/workspace";
import { scopedDb } from "@/server/db/scoped";
import { warmupState } from "@/server/sending/warmup";
import { isWithinWindow } from "@/server/sending/window";
import { localDate } from "@/server/sending/zone";
import { describeWorker } from "@/server/worker-health";

export const metadata = { title: "Today" };

/**
 * The home screen — "what has to happen today for mail to go out".
 *
 * Replaces the Phase 0 build-status readout, which had stopped being true at
 * Phase 3. The operator opens the app once in the morning; this page answers
 * two questions in order:
 *
 * 1. **Will anything send today?** Every condition the send path checks — the
 *    worker's heartbeat, the kill switch, mailbox health, an active campaign with
 *    people in it — as one checklist. A single red line here is the whole
 *    reason a day goes by with nothing sent, so it sits at the top.
 * 2. **What is waiting on me?** Drafts to approve, replies to answer, tasks due.
 *    Each one links straight to the screen that clears it.
 */

/** Intents that want a human answer. The rest are noise or already handled. */
const NEEDS_ANSWER = new Set(["positive", "interested_later", "objection", "neutral"]);

const INTENT_LABEL: Record<string, string> = {
  positive: "positive",
  interested_later: "later",
  neutral: "neutral",
  objection: "objection",
};

/** How far back a reply still counts as "waiting on me". */
const REPLY_WINDOW_MS = 14 * 24 * 60 * 60 * 1_000;

type CheckState = "ok" | "warn" | "fail";

interface Check {
  label: string;
  state: CheckState;
  detail: string;
  /** What to do about it, when there is something to do. */
  fix?: React.ReactNode;
}

export default async function TodayPage(): Promise<React.JSX.Element> {
  const session = await getSession();
  if (!session?.user?.workspaceId) redirect("/login");

  return (
    <ConsoleShell>
      <TodayContent
        workspaceId={session.user.workspaceId}
        userId={session.user.id ?? null}
      />
    </ConsoleShell>
  );
}

async function TodayContent({
  workspaceId,
  userId,
}: {
  workspaceId: string;
  userId: string | null;
}): Promise<React.JSX.Element> {
  const now = new Date();
  const data = scopedDb(workspaceId, { userId });

  const [workspace, mailboxes, beat, campaigns, approvals, drafts, tasks, replies] =
    await Promise.all([
      getWorkspaceSendingContext(workspaceId),
      data.mailboxes.findMany({ orderBy: (t) => t.createdAt }),
      latestHeartbeat(),
      listCampaigns(workspaceId),
      listPendingApprovals(workspaceId),
      listDrafts(workspaceId, { onlyPending: true }),
      listOpenTasks(workspaceId),
      listInboxReplies(workspaceId, 50),
    ]);

  const sentCounts = await Promise.all(
    mailboxes.map((mailbox) =>
      sendCountForDate({
        workspaceId,
        mailboxId: mailbox.id,
        date: localDate(now, mailbox.timezone),
      }),
    ),
  );
  const sentToday = sentCounts.reduce((total, n) => total + n, 0);
  const limitToday = mailboxes.reduce(
    (total, mailbox) =>
      total +
      warmupState(
        {
          warmupStartedAt: mailbox.warmupStartedAt,
          dailyCap: mailbox.dailyCap,
          timezone: mailbox.timezone,
        },
        now,
      ).limit,
    0,
  );
  const windowOpen = mailboxes.some((mailbox) =>
    isWithinWindow(
      {
        timezone: mailbox.timezone,
        sendingDays: mailbox.sendingDays,
        windowStart: mailbox.windowStart,
        windowEnd: mailbox.windowEnd,
      },
      now,
    ),
  );

  const worker = describeWorker(beat, now);
  const activeCampaigns = campaigns.filter((c) => c.status === "active");
  const peopleInFlight = activeCampaigns.reduce((total, c) => total + c.activeCount, 0);
  const unhealthy = mailboxes.filter((m) => m.status !== "healthy");

  const repliesToAnswer = replies.filter(
    (r) =>
      r.intent !== null &&
      NEEDS_ANSWER.has(r.intent) &&
      now.getTime() - r.receivedAt.getTime() < REPLY_WINDOW_MS,
  );
  const tasksDue = tasks.filter((t) => t.dueAt === null || t.dueAt <= now);
  const toApprove = approvals.length + drafts.length;

  const checks: Check[] = [
    worker.status === "up"
      ? {
          label: "Worker",
          state: "ok",
          detail: "running — mail is being sent and replies synced",
        }
      : {
          label: "Worker",
          state: "fail",
          detail: "not running — nothing sends and no replies are read until it starts",
          fix: (
            <>
              On the laptop, run <code className="font-mono">npm run worker:prod</code>
            </>
          ),
        },
    workspace.sendingPaused
      ? {
          label: "Sending switch",
          state: "fail",
          detail: "paused — every send is on hold",
          fix: <FixLink href="/settings">Turn sending back on</FixLink>,
        }
      : { label: "Sending switch", state: "ok", detail: "on" },
    mailboxes.length === 0
      ? {
          label: "Mailbox",
          state: "fail",
          detail: "no mailbox connected",
          fix: <FixLink href="/settings">Connect a mailbox</FixLink>,
        }
      : unhealthy.length > 0
        ? {
            label: "Mailbox",
            state: "fail",
            detail: `${unhealthy.map((m) => `${m.email}: ${m.status}`).join(", ")}`,
            fix: <FixLink href="/settings">Reconnect it</FixLink>,
          }
        : {
            label: "Mailbox",
            state: "ok",
            detail: `${mailboxes.length === 1 ? mailboxes[0]!.email : `${mailboxes.length} mailboxes`} healthy`,
          },
    peopleInFlight === 0
      ? {
          label: "People in a campaign",
          state: "fail",
          detail:
            activeCampaigns.length === 0
              ? "no active campaign — nothing is scheduled to send"
              : "active campaigns have no one left to email",
          fix: <FixLink href="/leads">Add new leads to a campaign</FixLink>,
        }
      : peopleInFlight < limitToday
        ? {
            label: "People in a campaign",
            state: "warn",
            detail: `${peopleInFlight} in progress — fewer than today's limit of ${limitToday}`,
            fix: <FixLink href="/leads">Add more leads</FixLink>,
          }
        : {
            label: "People in a campaign",
            state: "ok",
            detail: `${peopleInFlight} in progress across ${activeCampaigns.length} campaign${activeCampaigns.length === 1 ? "" : "s"}`,
          },
    approvals.length > 0
      ? {
          label: "Approvals",
          state: "warn",
          detail: `${approvals.length} campaign email${approvals.length === 1 ? "" : "s"} held until you approve`,
          fix: <FixLink href="/drafts">Review drafts</FixLink>,
        }
      : { label: "Approvals", state: "ok", detail: "nothing held for approval" },
  ];

  const blocking = checks.filter((c) => c.state === "fail").length;

  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 px-4 py-6 sm:px-6">
      <header className="flex flex-col gap-1">
        <h1 className="text-lg font-semibold tracking-tight">Today</h1>
        <p className="text-sm text-muted-foreground">
          {now.toLocaleDateString("en-GB", {
            weekday: "long",
            day: "numeric",
            month: "long",
            timeZone: mailboxes[0]?.timezone ?? "UTC",
          })}
          {" · "}
          sending window {windowOpen ? "open" : "closed"}
        </p>
      </header>

      {/* The numbers that matter, at a glance. */}
      <section
        aria-label="Today's numbers"
        className="grid grid-cols-2 gap-3 md:grid-cols-4"
      >
        <Stat label="Sent today" value={`${sentToday}`} suffix={`/ ${limitToday}`} />
        <Stat label="In campaigns" value={`${peopleInFlight}`} suffix="people" />
        <Stat
          label="Replies to answer"
          value={`${repliesToAnswer.length}`}
          tone={repliesToAnswer.length > 0 ? "attention" : undefined}
        />
        <Stat
          label="Waiting on you"
          value={`${toApprove + tasksDue.length}`}
          tone={toApprove + tasksDue.length > 0 ? "attention" : undefined}
        />
      </section>

      <section
        aria-labelledby="send-check"
        className="rounded-lg border border-border bg-card"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border px-4 py-3">
          <h2 id="send-check" className="text-sm font-medium tracking-tight">
            Will mail go out today?
          </h2>
          <p
            className={cn(
              "text-xs font-medium",
              blocking === 0 ? "text-positive" : "text-destructive",
            )}
          >
            {blocking === 0
              ? "Yes — everything is in place"
              : `No — ${blocking} thing${blocking === 1 ? "" : "s"} to fix`}
          </p>
        </div>
        <ul className="divide-y divide-border">
          {checks.map((check) => (
            <CheckRow key={check.label} check={check} />
          ))}
        </ul>
      </section>

      <section aria-labelledby="queue" className="flex flex-col gap-3">
        <h2 id="queue" className="text-sm font-medium tracking-tight">
          Waiting on you
        </h2>
        <div className="grid gap-3 sm:grid-cols-3">
          <ActionCard
            href="/drafts"
            icon={FileText}
            count={toApprove}
            label="Drafts to approve"
            empty="Nothing to review"
          />
          <ActionCard
            href="/inbox"
            icon={Inbox}
            count={repliesToAnswer.length}
            label="Replies to answer"
            empty="No one waiting on a reply"
          />
          <ActionCard
            href="/tasks"
            icon={ListChecks}
            count={tasksDue.length}
            label="Tasks due"
            empty="No tasks due"
          />
        </div>
      </section>

      {repliesToAnswer.length > 0 ? (
        <section aria-labelledby="recent-replies" className="flex flex-col gap-3">
          <div className="flex items-baseline justify-between gap-2">
            <h2 id="recent-replies" className="text-sm font-medium tracking-tight">
              People who wrote back
            </h2>
            <Link
              href="/inbox"
              className="text-xs text-primary underline-offset-4 hover:underline"
            >
              Open inbox →
            </Link>
          </div>
          <ul className="divide-y divide-border rounded-lg border border-border">
            {repliesToAnswer.slice(0, 5).map((reply) => (
              <ReplyRow key={reply.id} reply={reply} now={now} />
            ))}
          </ul>
        </section>
      ) : null}

      <section aria-labelledby="campaigns" className="flex flex-col gap-3">
        <div className="flex items-baseline justify-between gap-2">
          <h2 id="campaigns" className="text-sm font-medium tracking-tight">
            Active campaigns
          </h2>
          <Link
            href="/campaigns"
            className="text-xs text-primary underline-offset-4 hover:underline"
          >
            All campaigns →
          </Link>
        </div>
        {activeCampaigns.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
            No campaign is running. Create one and add leads to it so mail goes out every
            day.
          </p>
        ) : (
          <ul className="divide-y divide-border rounded-lg border border-border">
            {activeCampaigns.map((campaign) => (
              <li key={campaign.id}>
                <Link
                  href={`/campaigns/${campaign.id}`}
                  className="flex min-h-11 flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2.5 text-sm hover:bg-muted/40 focus-visible:bg-muted/40 focus-visible:outline-none"
                >
                  <Megaphone
                    aria-hidden="true"
                    className="size-4 shrink-0 text-muted-foreground"
                  />
                  <span className="min-w-0 flex-1 truncate font-medium">
                    {campaign.name}
                  </span>
                  <span data-numeric className="text-xs text-muted-foreground">
                    {campaign.activeCount} in progress · {campaign.sentCount} sent ·{" "}
                    {campaign.stepCount} step{campaign.stepCount === 1 ? "" : "s"}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}

function FixLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <Link href={href} className="text-primary underline-offset-4 hover:underline">
      {children} →
    </Link>
  );
}

const CHECK_ICON: Record<CheckState, LucideIcon> = {
  ok: CheckCircle2,
  warn: CircleDashed,
  fail: CircleAlert,
};

const CHECK_TONE: Record<CheckState, string> = {
  ok: "text-positive",
  warn: "text-warning",
  fail: "text-destructive",
};

// Colour is never the only signal — the icon shape and the word differ too.
const CHECK_WORD: Record<CheckState, string> = {
  ok: "OK",
  warn: "Check",
  fail: "Fix",
};

function CheckRow({ check }: { check: Check }): React.JSX.Element {
  const Icon = CHECK_ICON[check.state];
  return (
    <li className="flex items-start gap-3 px-4 py-3">
      <Icon
        aria-hidden="true"
        className={cn("mt-0.5 size-4 shrink-0", CHECK_TONE[check.state])}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p className="text-sm">
          <span className="font-medium">{check.label}</span>
          <span className="sr-only"> — {CHECK_WORD[check.state]}</span>
        </p>
        <p className="text-xs break-words text-muted-foreground">{check.detail}</p>
        {check.fix ? <p className="text-xs">{check.fix}</p> : null}
      </div>
      <span
        aria-hidden="true"
        className={cn(
          "shrink-0 text-[0.6875rem] font-medium uppercase",
          CHECK_TONE[check.state],
        )}
      >
        {CHECK_WORD[check.state]}
      </span>
    </li>
  );
}

function Stat({
  label,
  value,
  suffix,
  tone,
}: {
  label: string;
  value: string;
  suffix?: string;
  tone?: "attention";
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-1 rounded-lg border border-border bg-card px-4 py-3">
      <p className="text-[0.6875rem] tracking-wider text-muted-foreground uppercase">
        {label}
      </p>
      <p data-numeric className="flex items-baseline gap-1.5">
        <span
          className={cn(
            "text-2xl font-semibold tracking-tight",
            tone === "attention" && "text-primary",
          )}
        >
          {value}
        </span>
        {suffix ? <span className="text-xs text-muted-foreground">{suffix}</span> : null}
      </p>
    </div>
  );
}

function ActionCard({
  href,
  icon: Icon,
  count,
  label,
  empty,
}: {
  href: string;
  icon: LucideIcon;
  count: number;
  label: string;
  empty: string;
}): React.JSX.Element {
  return (
    <Link
      href={href}
      className={cn(
        "flex min-h-11 items-center gap-3 rounded-lg border px-4 py-3 transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        count > 0 ? "border-primary/40" : "border-border",
      )}
    >
      <Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-sm font-medium">{label}</span>
        <span className="text-xs text-muted-foreground">
          {count > 0 ? `${count} waiting` : empty}
        </span>
      </span>
      <span
        data-numeric
        className={cn(
          "text-lg font-semibold",
          count > 0 ? "text-primary" : "text-muted-foreground",
        )}
      >
        {count}
      </span>
    </Link>
  );
}

function ReplyRow({ reply, now }: { reply: InboxReply; now: Date }): React.JSX.Element {
  const hours = Math.round((now.getTime() - reply.receivedAt.getTime()) / 3_600_000);
  const age =
    hours < 1
      ? "just now"
      : hours < 48
        ? `${hours}h ago`
        : `${Math.round(hours / 24)}d ago`;
  return (
    <li>
      <Link
        href="/inbox"
        className="flex min-h-11 flex-col gap-0.5 px-4 py-2.5 hover:bg-muted/40 focus-visible:bg-muted/40 focus-visible:outline-none"
      >
        <span className="flex flex-wrap items-baseline gap-x-2 text-sm">
          <span className="font-medium">{reply.leadName ?? reply.fromEmail}</span>
          {reply.companyName ? (
            <span className="text-xs text-muted-foreground">{reply.companyName}</span>
          ) : null}
          <span className="ml-auto text-xs text-muted-foreground">
            {INTENT_LABEL[reply.intent ?? ""] ?? reply.intent} · {age}
          </span>
        </span>
        {reply.snippet ? (
          <span className="line-clamp-1 text-xs text-muted-foreground">
            {reply.snippet}
          </span>
        ) : null}
      </Link>
    </li>
  );
}
