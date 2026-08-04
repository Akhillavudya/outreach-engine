"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { updateBookingUrlAction } from "@/server/meetings/actions";

/**
 * Booking setup — `PLAN.md` §8 Phase 8, the operator-facing half.
 *
 * Two one-time steps, and the screen says so plainly because they are the only
 * two: paste your Cal.com link here, paste the URL below into Cal.com. Nothing
 * about meetings works until both are done, and an operator who has done one
 * will otherwise wait for bookings that never arrive.
 *
 * §7: every automated decision is visible. The calendar-permission line is
 * driven by the scopes Google actually granted, not by what the app asked for —
 * a mailbox connected before this phase has no calendar access until it is
 * reconnected once, and saying so here is cheaper than the operator discovering
 * it as a call that never reached their calendar.
 */

export interface BookingPanelProps {
  bookingUrl: string | null;
  /** Built server-side: it contains a signed workspace token. */
  webhookUrl: string;
  /** False when `CALCOM_WEBHOOK_SECRET` is not set — the endpoint 503s. */
  webhookConfigured: boolean;
  /** Null when no mailbox is connected at all. */
  calendarConnected: boolean | null;
}

export function BookingPanel({
  bookingUrl,
  webhookUrl,
  webhookConfigured,
  calendarConnected,
}: BookingPanelProps): React.JSX.Element {
  const [value, setValue] = useState(bookingUrl ?? "");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [pending, startTransition] = useTransition();
  const router = useRouter();

  function save(event: React.FormEvent): void {
    event.preventDefault();
    setError(null);
    setNotice(null);

    startTransition(async () => {
      const result = await updateBookingUrlAction({ bookingUrl: value });
      if (result.ok) {
        setNotice(value.trim() ? "Saved." : "Booking link removed.");
        router.refresh();
      } else {
        setError(result.error);
      }
    });
  }

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(webhookUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2_000);
    } catch {
      // Clipboard access can be refused. The input below is selectable, which
      // is why the URL is rendered as text and not hidden behind the button.
      setError("Could not copy. Select the URL and copy it by hand.");
    }
  }

  return (
    <section
      aria-labelledby="booking-heading"
      className="flex flex-col gap-4 rounded-lg border border-border bg-card px-4 py-4"
    >
      <div className="flex flex-col gap-1">
        <h2 id="booking-heading" className="text-sm font-semibold tracking-tight">
          Booking
        </h2>
        <p className="max-w-prose text-xs text-muted-foreground">
          Two one-time steps. Paste your Cal.com link below, then paste the webhook URL
          into Cal.com. After that, every booking appears in Meetings, lands on your
          Google Calendar, and moves the lead by itself.
        </p>
      </div>

      <form onSubmit={save} className="flex flex-col gap-2">
        <Label htmlFor="booking-url" className="text-xs">
          Your booking link
        </Label>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            id="booking-url"
            name="bookingUrl"
            type="url"
            inputMode="url"
            value={value}
            onChange={(event) => setValue(event.target.value)}
            placeholder="https://cal.com/you/30min"
            className="min-w-0 flex-1 font-mono text-xs"
          />
          <Button type="submit" size="sm" disabled={pending}>
            {pending ? "Saving…" : "Save"}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          Use it in a follow-up step as{" "}
          <code className="font-mono text-foreground">{"{{bookingLink}}"}</code> — it goes
          out with the prospect&rsquo;s name and email already filled in. Leave it out of
          the first email; a link in a cold opener reads as a pitch.
        </p>
      </form>

      <div className="flex flex-col gap-2 border-t border-border pt-4">
        <Label htmlFor="webhook-url" className="text-xs">
          Webhook URL for Cal.com
        </Label>
        <div className="flex flex-wrap items-center gap-2">
          <input
            id="webhook-url"
            readOnly
            value={webhookUrl}
            onFocus={(event) => event.currentTarget.select()}
            className="min-w-0 flex-1 rounded-md border border-border bg-muted px-2 py-1 font-mono text-xs text-foreground"
          />
          <Button type="button" size="sm" variant="ghost" onClick={() => void copy()}>
            {copied ? "Copied" : "Copy"}
          </Button>
        </div>
        <p className="max-w-prose text-xs text-muted-foreground">
          In Cal.com: Settings → Developer → Webhooks → New. Subscribe to booking
          created, rescheduled and cancelled. Treat this URL as a password — anyone
          holding it can post bookings into this workspace.
        </p>

        {webhookConfigured ? null : (
          <p role="alert" className="max-w-prose text-xs text-warning">
            <code className="font-mono">CALCOM_WEBHOOK_SECRET</code> is not set, so the
            endpoint refuses every delivery. Copy the signing secret Cal.com shows when
            you create the webhook into that environment variable and restart.
          </p>
        )}
      </div>

      <div className="flex flex-col gap-1 border-t border-border pt-4">
        <h3 className="text-xs font-semibold tracking-tight">Google Calendar</h3>
        {calendarConnected === null ? (
          <p className="max-w-prose text-xs text-muted-foreground">
            Connect a mailbox below and bookings will be written to its calendar.
          </p>
        ) : calendarConnected ? (
          <p className="max-w-prose text-xs text-muted-foreground">
            Connected. Bookings are written to your calendar, and if you move or delete an
            event there, the meeting here follows within five minutes.
          </p>
        ) : (
          <p role="alert" className="max-w-prose text-xs text-warning">
            This mailbox was connected before calendar access existed, and Google cannot
            add a permission to a grant that already exists. Reconnect it below — once —
            and calendar sync starts working. Sending and reply sync are unaffected in the
            meantime.
          </p>
        )}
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
    </section>
  );
}
