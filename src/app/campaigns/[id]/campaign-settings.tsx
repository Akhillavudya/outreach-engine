"use client";

import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";

import {
  fromTimeValue,
  TimeWindowFields,
  toTimeValue,
} from "@/components/time-window-fields";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  setCampaignStatusAction,
  updateCampaignAction,
} from "@/server/campaigns/actions";

/**
 * Campaign settings — the four status buttons, the mailbox, and the three
 * toggles that change what the sending engine does.
 *
 * Each toggle carries one sentence of consequence rather than a label alone.
 * §7: "Every automated decision must be visible" — a checkbox called "track
 * opens" with nothing under it asks the operator to already know what §3.2 says
 * about Apple Mail Privacy Protection.
 */

export interface CampaignView {
  id: string;
  name: string;
  status: "draft" | "active" | "paused" | "archived";
  mailboxId: string | null;
  dailyCap: number | null;
  sendingDays: number[] | null;
  windowStart: number | null;
  windowEnd: number | null;
  stopOnReply: boolean;
  requireApproval: boolean;
  trackOpens: boolean;
}

export interface MailboxChoice {
  id: string;
  email: string;
  status: "healthy" | "degraded" | "disconnected";
  dailyCap: number;
}

const SELECT_CLASS =
  "h-8 w-full rounded-md border border-border bg-transparent px-2 text-sm focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none";

const STATUSES = ["draft", "active", "paused", "archived"] as const;

export function CampaignSettings({
  campaign,
  mailboxes,
  activationBlocker,
}: {
  campaign: CampaignView;
  mailboxes: MailboxChoice[];
  activationBlocker: string | null;
}): React.JSX.Element {
  const router = useRouter();
  const nameId = useId();
  const mailboxFieldId = useId();
  const capId = useId();

  const [name, setName] = useState(campaign.name);
  const [mailboxId, setMailboxId] = useState(campaign.mailboxId ?? "");
  const [dailyCap, setDailyCap] = useState(
    campaign.dailyCap === null ? "" : String(campaign.dailyCap),
  );
  const [overrideWindow, setOverrideWindow] = useState(
    campaign.windowStart !== null || campaign.sendingDays !== null,
  );
  const [window, setWindow] = useState({
    start: toTimeValue(campaign.windowStart ?? 9 * 60),
    end: toTimeValue(campaign.windowEnd ?? 17 * 60),
    days: campaign.sendingDays ?? [1, 2, 3, 4, 5],
  });
  const [stopOnReply, setStopOnReply] = useState(campaign.stopOnReply);
  const [requireApproval, setRequireApproval] = useState(campaign.requireApproval);
  const [trackOpens, setTrackOpens] = useState(campaign.trackOpens);

  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [pending, startTransition] = useTransition();

  const chosen = mailboxes.find((mailbox) => mailbox.id === mailboxId);

  function save(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    setError(null);
    setMessage(null);

    const start = overrideWindow ? fromTimeValue(window.start) : null;
    const end = overrideWindow ? fromTimeValue(window.end) : null;

    if (overrideWindow && (start === null || end === null)) {
      setError("Enter both times as HH:MM.");
      return;
    }
    if (overrideWindow && window.days.length === 0) {
      setError("Pick at least one sending day, or nothing in this campaign will send.");
      return;
    }

    startTransition(async () => {
      const result = await updateCampaignAction({
        campaignId: campaign.id,
        name,
        mailboxId: mailboxId === "" ? null : mailboxId,
        dailyCap: dailyCap.trim() === "" ? null : Number(dailyCap),
        sendingDays: overrideWindow ? window.days : null,
        windowStart: start,
        windowEnd: end,
        stopOnReply,
        requireApproval,
        trackOpens,
      });

      if (!result.ok) {
        setError(result.error);
        return;
      }
      setMessage(result.data.message);
      router.refresh();
    });
  }

  function changeStatus(status: (typeof STATUSES)[number]): void {
    setError(null);
    setMessage(null);

    if (status === "archived" && !confirmArchive) {
      setConfirmArchive(true);
      return;
    }

    startTransition(async () => {
      const result = await setCampaignStatusAction({ campaignId: campaign.id, status });
      setConfirmArchive(false);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setMessage(result.data.message);
      router.refresh();
    });
  }

  return (
    <section
      aria-labelledby={`${nameId}-heading`}
      className="flex flex-col gap-4 rounded-lg border border-border p-4"
    >
      <h2 id={`${nameId}-heading`} className="text-sm font-semibold">
        Settings
      </h2>

      {campaign.status !== "active" && activationBlocker ? (
        <Alert>
          <AlertTitle>Not ready to activate</AlertTitle>
          <AlertDescription>{activationBlocker}</AlertDescription>
        </Alert>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        {STATUSES.map((status) => (
          <Button
            key={status}
            type="button"
            size="sm"
            variant={campaign.status === status ? "default" : "outline"}
            disabled={pending || campaign.status === status}
            onClick={() => changeStatus(status)}
          >
            {status === "archived" && confirmArchive ? "Confirm archive" : status}
          </Button>
        ))}
        {confirmArchive ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => setConfirmArchive(false)}
          >
            Cancel
          </Button>
        ) : null}
      </div>

      {confirmArchive ? (
        <p role="alert" className="text-xs text-muted-foreground">
          Archiving stops the tick from touching this campaign and blocks new enrolments.
          Everything already sent stays on each lead&rsquo;s timeline.
        </p>
      ) : null}

      <form onSubmit={save} className="flex flex-col gap-4 border-t border-border pt-4">
        <div className="grid gap-4 sm:grid-cols-3">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={nameId}>Name</Label>
            <Input
              id={nameId}
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={120}
              required
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor={mailboxFieldId}>Sends from</Label>
            <select
              id={mailboxFieldId}
              value={mailboxId}
              onChange={(event) => setMailboxId(event.target.value)}
              className={SELECT_CLASS}
            >
              <option value="">No mailbox chosen</option>
              {mailboxes.map((mailbox) => (
                <option key={mailbox.id} value={mailbox.id}>
                  {mailbox.email}
                  {mailbox.status === "healthy" ? "" : ` — ${mailbox.status}`}
                </option>
              ))}
            </select>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor={capId}>Daily cap</Label>
            <Input
              id={capId}
              type="number"
              inputMode="numeric"
              min={0}
              max={500}
              value={dailyCap}
              placeholder={chosen ? String(chosen.dailyCap) : "inherit"}
              onChange={(event) => setDailyCap(event.target.value)}
            />
            <span className="text-xs text-muted-foreground">
              Leave blank to inherit the mailbox&rsquo;s cap
              {chosen ? ` (${chosen.dailyCap})` : ""}. A campaign cap can only lower it,
              never raise it past what the mailbox allows.
            </span>
          </div>
        </div>

        <div className="flex flex-col gap-3 border-t border-border pt-4">
          <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
            <Checkbox
              checked={overrideWindow}
              onCheckedChange={(checked) => setOverrideWindow(checked === true)}
            />
            Use a different sending window for this campaign
          </label>

          {overrideWindow ? (
            <TimeWindowFields value={window} onChange={setWindow} />
          ) : (
            <p className="text-xs text-muted-foreground">
              Inheriting the mailbox&rsquo;s window and days.
            </p>
          )}
        </div>

        <div className="flex flex-col gap-3 border-t border-border pt-4">
          <Toggle
            checked={stopOnReply}
            onChange={setStopOnReply}
            label="Stop the sequence when they reply"
            consequence="On by default. A reply cancels every pending step for that lead — in this campaign and in every other one they are enrolled in."
          />
          <Toggle
            checked={requireApproval}
            onChange={setRequireApproval}
            label="Hold every step for approval"
            consequence="Each rendered step waits in Drafts until you read it. Off, and steps go straight out — except low-confidence AI drafts, which are always held."
          />
          <Toggle
            checked={trackOpens}
            onChange={setTrackOpens}
            label="Track opens"
            consequence="Off by default. Apple Mail Privacy Protection pre-fetches images, so open rate is mostly noise — it is never used as a headline metric here, and the pixel is one more thing a spam filter can dislike."
          />
        </div>

        <div className="flex items-center gap-3">
          <Button type="submit" disabled={pending}>
            {pending ? "Saving…" : "Save settings"}
          </Button>
          {error ? (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          ) : null}
          {message && !error ? (
            <p role="status" aria-live="polite" className="text-xs text-muted-foreground">
              {message}
            </p>
          ) : null}
        </div>
      </form>
    </section>
  );
}

function Toggle({
  checked,
  onChange,
  label,
  consequence,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  consequence: string;
}): React.JSX.Element {
  const id = useId();

  return (
    <div className="flex flex-col gap-1">
      <label
        htmlFor={id}
        className="flex min-h-11 cursor-pointer items-center gap-2 text-sm"
      >
        <Checkbox
          id={id}
          checked={checked}
          onCheckedChange={(next) => onChange(next === true)}
          aria-describedby={`${id}-why`}
        />
        {label}
      </label>
      <p id={`${id}-why`} className="max-w-prose pl-6 text-xs text-muted-foreground">
        {consequence}
      </p>
    </div>
  );
}
