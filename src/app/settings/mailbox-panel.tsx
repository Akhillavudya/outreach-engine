"use client";

import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";

import {
  fromTimeValue,
  TimeWindowFields,
  toTimeValue,
} from "@/components/time-window-fields";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  disconnectMailboxAction,
  setWarmupAction,
  updateMailboxAction,
} from "@/server/sending/actions";

/**
 * One card per connected mailbox — §3.3's per-mailbox limits, made visible.
 *
 * §7: "Every automated decision must be visible and reversible." The numbers at
 * the top of each card are computed on the server by the same functions the
 * worker calls, so what is shown is what will happen — not a restatement of the
 * form fields below it.
 */

export interface MailboxView {
  id: string;
  email: string;
  status: "healthy" | "degraded" | "disconnected";
  lastError: string | null;
  /** Whether a refresh token is stored. Without one the mailbox cannot send. */
  connected: boolean;
  /**
   * Whether the stored grant includes `gmail.readonly`.
   *
   * False for every mailbox connected before Phase 7, because Google cannot
   * widen an existing grant. Such a mailbox sends perfectly and finds no
   * replies, which is exactly the kind of silent half-working state §7's
   * "errors say what happened and what to do" exists to prevent.
   */
  canReadReplies: boolean;
  /**
   * Whether Google Calendar works for this mailbox.
   *
   * Shown separately from `status`, and that separation is the point: a blocked
   * calendar used to mark the whole mailbox degraded, which stopped every send.
   * It now costs meeting sync and nothing else, and the notice below says so in
   * as many words — an operator who sees a red badge assumes their outreach has
   * stopped, and they would have been right to.
   */
  calendarStatus: "unknown" | "healthy" | "blocked";
  calendarError: string | null;
  dailyCap: number;
  windowStart: number;
  windowEnd: number;
  sendingDays: number[];
  timezone: string;
  sentToday: number;
  /** The ceiling actually in force today: the cap, or the warm-up ramp. */
  todaysLimit: number;
  warmupDay: number | null;
  warmupComplete: boolean;
  warmupDaysRemaining: number;
  windowOpen: boolean;
  nextWindowOpening: string | null;
}

export function MailboxPanel({
  mailboxes,
  googleConfigured,
  workspaceTimezone,
}: {
  mailboxes: MailboxView[];
  googleConfigured: boolean;
  workspaceTimezone: string;
}): React.JSX.Element {
  if (!googleConfigured) {
    return (
      <Alert variant="destructive">
        <AlertTitle>Google OAuth is not configured</AlertTitle>
        <AlertDescription>
          Set AUTH_GOOGLE_ID and AUTH_GOOGLE_SECRET in the environment and restart the
          app. Until then no mailbox can be connected and nothing can send.
        </AlertDescription>
      </Alert>
    );
  }

  if (mailboxes.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-border px-6 py-12 text-center">
        <p className="mx-auto max-w-prose text-sm text-muted-foreground">
          No mailbox connected yet. Connecting one asks Google for permission to send mail
          as that account, and to read it — reading is how replies, bounces and
          out-of-office notices are detected, and it is the only way a sequence can stop
          itself when someone answers.
        </p>
        <ConnectButton className="mt-4" label="Connect a Gmail mailbox" />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {mailboxes.map((mailbox) => (
        <MailboxCard
          key={mailbox.id}
          mailbox={mailbox}
          workspaceTimezone={workspaceTimezone}
        />
      ))}
      <ConnectButton label="Connect another mailbox" variant="outline" />
    </div>
  );
}

/**
 * A link, not a button with an `onClick`.
 *
 * The connect route sets an httpOnly cookie and redirects to Google in one
 * response, which a `fetch` cannot follow across origins. A plain navigation is
 * the whole mechanism.
 */
function ConnectButton({
  label,
  className,
  variant = "default",
}: {
  label: string;
  className?: string;
  variant?: "default" | "outline";
}): React.JSX.Element {
  return (
    <Button
      render={<a href="/api/mailboxes/google">{label}</a>}
      variant={variant}
      className={className ?? "self-start"}
    />
  );
}

function MailboxCard({
  mailbox,
  workspaceTimezone,
}: {
  mailbox: MailboxView;
  workspaceTimezone: string;
}): React.JSX.Element {
  return (
    <article className="flex flex-col gap-4 rounded-lg border border-border p-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h3 className="font-mono text-sm font-medium break-all">{mailbox.email}</h3>
          <StatusLine mailbox={mailbox} />
        </div>
        <StatusBadge status={mailbox.status} connected={mailbox.connected} />
      </header>

      {mailbox.lastError && mailbox.status !== "healthy" ? (
        <Alert variant="destructive">
          <AlertTitle>
            {mailbox.status === "disconnected"
              ? "Gmail disconnected — reconnect to resume sending"
              : "This mailbox is not sending"}
          </AlertTitle>
          <AlertDescription>{mailbox.lastError}</AlertDescription>
        </Alert>
      ) : null}

      {mailbox.calendarStatus === "blocked" && mailbox.calendarError ? (
        <Alert>
          <AlertTitle>Calendar sync is off — sending is unaffected</AlertTitle>
          <AlertDescription className="flex flex-col items-start gap-2">
            <span>{mailbox.calendarError}</span>
            <span className="text-muted-foreground">
              Booked calls are still recorded here and emails still go out. Until this is
              fixed, meetings are not written to Google Calendar and changes made there
              are not read back.
            </span>
          </AlertDescription>
        </Alert>
      ) : null}

      {mailbox.connected && !mailbox.canReadReplies ? (
        <Alert>
          <AlertTitle>Reply detection is off — reconnect to turn it on</AlertTitle>
          <AlertDescription className="flex flex-col items-start gap-2">
            <span>
              This mailbox was connected with permission to send only, so replies, bounces
              and out-of-office notices are not being seen — and sequences will not stop
              when someone answers. Google cannot add the permission to an existing
              connection; reconnecting once fixes it, and nothing already sent is
              affected.
            </span>
            <Button
              render={<a href="/api/mailboxes/google">Reconnect to enable replies</a>}
              variant="outline"
            />
          </AlertDescription>
        </Alert>
      ) : null}

      <Usage mailbox={mailbox} />
      <MailboxForm mailbox={mailbox} workspaceTimezone={workspaceTimezone} />
      <MailboxActions mailbox={mailbox} />
    </article>
  );
}

function StatusLine({ mailbox }: { mailbox: MailboxView }): React.JSX.Element {
  const window = `${toTimeValue(mailbox.windowStart)}–${toTimeValue(mailbox.windowEnd)} ${mailbox.timezone}`;

  return (
    <p className="text-xs text-muted-foreground">
      {mailbox.windowOpen ? (
        <>Window open now · {window}</>
      ) : mailbox.nextWindowOpening ? (
        <>
          Closed · opens{" "}
          <time dateTime={mailbox.nextWindowOpening}>
            {new Date(mailbox.nextWindowOpening).toLocaleString()}
          </time>
        </>
      ) : (
        <>No sending days selected — this mailbox will never send</>
      )}
    </p>
  );
}

function StatusBadge({
  status,
  connected,
}: {
  status: MailboxView["status"];
  connected: boolean;
}): React.JSX.Element {
  if (!connected) return <Badge variant="outline">Not connected</Badge>;
  if (status === "healthy") return <Badge variant="secondary">Healthy</Badge>;
  return (
    <Badge variant="destructive">
      {status === "degraded" ? "Degraded" : "Disconnected"}
    </Badge>
  );
}

/**
 * Today's usage against today's ceiling.
 *
 * The distinction between the cap and the warm-up limit is spelled out rather
 * than collapsed into one number: an operator who sees "10 of 10" and a cap of
 * 50 configured below would otherwise conclude the app is broken.
 */
function Usage({ mailbox }: { mailbox: MailboxView }): React.JSX.Element {
  const used = Math.min(mailbox.sentToday, mailbox.todaysLimit);
  const percent = mailbox.todaysLimit > 0 ? (used / mailbox.todaysLimit) * 100 : 100;
  const atCap = mailbox.sentToday >= mailbox.todaysLimit;

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-xs text-muted-foreground">Sent today</span>
        <span className="font-mono text-xs">
          {mailbox.sentToday} / {mailbox.todaysLimit}
        </span>
      </div>

      <div
        role="progressbar"
        aria-valuenow={mailbox.sentToday}
        aria-valuemin={0}
        aria-valuemax={mailbox.todaysLimit}
        aria-label={`Sends used today from ${mailbox.email}`}
        className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
      >
        <div
          className={`h-full rounded-full ${atCap ? "bg-destructive" : "bg-primary"}`}
          style={{ width: `${Math.min(100, percent)}%` }}
        />
      </div>

      <p className="text-xs text-muted-foreground">
        {mailbox.warmupDay !== null && !mailbox.warmupComplete ? (
          <>
            Warm-up day {mailbox.warmupDay}: today&rsquo;s ceiling is{" "}
            {mailbox.todaysLimit}, rising by 5 a day. {mailbox.warmupDaysRemaining}{" "}
            {mailbox.warmupDaysRemaining === 1 ? "day" : "days"} until it reaches the{" "}
            {mailbox.dailyCap} cap.
          </>
        ) : mailbox.warmupComplete ? (
          <>Warm-up complete — the full daily cap applies.</>
        ) : (
          <>
            No warm-up running. The full daily cap applies from the first send, which is
            only safe on a mailbox that has been sending for a while.
          </>
        )}
      </p>
    </div>
  );
}

function MailboxForm({
  mailbox,
  workspaceTimezone,
}: {
  mailbox: MailboxView;
  workspaceTimezone: string;
}): React.JSX.Element {
  const router = useRouter();
  const capId = useId();
  const zoneId = useId();
  const capHintId = `${capId}-hint`;

  const [dailyCap, setDailyCap] = useState(String(mailbox.dailyCap));
  const [start, setStart] = useState(toTimeValue(mailbox.windowStart));
  const [end, setEnd] = useState(toTimeValue(mailbox.windowEnd));
  const [days, setDays] = useState<number[]>(mailbox.sendingDays);
  const [zone, setZone] = useState(mailbox.timezone);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [pending, startTransition] = useTransition();

  function submit(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    setError(null);
    setSaved(false);

    const windowStart = fromTimeValue(start);
    const windowEnd = fromTimeValue(end);
    if (windowStart === null || windowEnd === null) {
      setError("Enter both times as HH:MM.");
      return;
    }
    if (days.length === 0) {
      setError("Pick at least one sending day, or the mailbox will never send.");
      return;
    }

    startTransition(async () => {
      const result = await updateMailboxAction({
        mailboxId: mailbox.id,
        dailyCap,
        windowStart,
        windowEnd,
        sendingDays: days,
        timezone: zone,
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setSaved(true);
      router.refresh();
    });
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-4 border-t border-border pt-4">
      <div className="flex flex-col gap-1.5 sm:max-w-56">
        <Label htmlFor={capId}>Daily cap</Label>
        <Input
          id={capId}
          type="number"
          inputMode="numeric"
          min={0}
          max={200}
          value={dailyCap}
          onChange={(event) => setDailyCap(event.target.value)}
          aria-describedby={capHintId}
        />
        <span id={capHintId} className="text-xs text-muted-foreground">
          Sends per day. 50 is a sane ceiling for one Gmail account.
        </span>
      </div>

      <TimeWindowFields
        value={{ start, end, days }}
        onChange={(next) => {
          setStart(next.start);
          setEnd(next.end);
          setDays(next.days);
        }}
        hint="Weekdays only, unless you have a reason. A cold email arriving at 09:00 on a Sunday reads as automated because it is."
      />

      <div className="flex flex-col gap-1.5">
        <Label htmlFor={zoneId}>Mailbox time zone</Label>
        <Input
          id={zoneId}
          value={zone}
          onChange={(event) => setZone(event.target.value)}
          required
          placeholder={workspaceTimezone}
        />
        <span className="text-xs text-muted-foreground">
          The window is measured in this zone, unless the lead&rsquo;s own zone is known —
          then theirs wins, so nobody is written to at 03:00 their time.
        </span>
      </div>

      <div className="flex items-center gap-3">
        <Button type="submit" disabled={pending}>
          {pending ? "Saving…" : "Save sending rules"}
        </Button>
        {error ? (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : null}
        {saved && !error ? (
          <p role="status" className="text-xs text-muted-foreground">
            Saved.
          </p>
        ) : null}
      </div>
    </form>
  );
}

function MailboxActions({ mailbox }: { mailbox: MailboxView }): React.JSX.Element {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [pending, startTransition] = useTransition();

  const warming = mailbox.warmupDay !== null && !mailbox.warmupComplete;

  function toggleWarmup(): void {
    setError(null);
    startTransition(async () => {
      const result = await setWarmupAction({
        mailboxId: mailbox.id,
        warming: mailbox.warmupDay === null,
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      router.refresh();
    });
  }

  function disconnect(): void {
    setError(null);
    startTransition(async () => {
      const result = await disconnectMailboxAction({ mailboxId: mailbox.id });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setConfirming(false);
      router.refresh();
    });
  }

  return (
    <div className="flex flex-col gap-2 border-t border-border pt-4">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" onClick={toggleWarmup} disabled={pending}>
          {mailbox.warmupDay === null
            ? "Start warm-up"
            : warming
              ? "Skip warm-up"
              : "Restart warm-up"}
        </Button>

        {mailbox.connected ? (
          confirming ? (
            <>
              <Button
                type="button"
                variant="destructive"
                onClick={disconnect}
                disabled={pending}
              >
                {pending ? "Disconnecting…" : "Yes, disconnect"}
              </Button>
              <Button
                type="button"
                variant="ghost"
                onClick={() => setConfirming(false)}
                disabled={pending}
              >
                Cancel
              </Button>
            </>
          ) : (
            <Button type="button" variant="ghost" onClick={() => setConfirming(true)}>
              Disconnect
            </Button>
          )
        ) : (
          <Button
            render={<a href="/api/mailboxes/google">Reconnect</a>}
            variant="outline"
          />
        )}
      </div>

      <p className="max-w-prose text-xs text-muted-foreground">
        {confirming
          ? "Disconnecting clears the stored credentials and revokes this app's access at Google. The mailbox row is kept so everything you have already sent from it stays on the timeline."
          : mailbox.warmupDay === null
            ? "Start warm-up on a new address: 10 sends on day one, +5 each day until the cap. Skip it only for a mailbox that has been sending for months."
            : "The ramp is computed from when warm-up started, so it cannot be raised by editing the cap."}
      </p>

      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
