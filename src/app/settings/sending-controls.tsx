"use client";

import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  setKillSwitchAction,
  updateWorkspaceSendingAction,
} from "@/server/sending/actions";

/**
 * The two workspace-wide sending controls: §3.3's kill switch and §3.2's
 * mandatory postal address.
 *
 * They share a card because they share a failure mode — either one can stop
 * every email in the system — and an operator who has just paused sending is
 * exactly the one who should see, immediately below, whether the thing that
 * blocks sending outright is configured.
 */

export function SendingControls({
  sendingPaused,
  postalAddress,
  timezone,
}: {
  sendingPaused: boolean;
  postalAddress: string | null;
  timezone: string;
}): React.JSX.Element {
  return (
    <section aria-labelledby="workspace-heading" className="flex flex-col gap-4">
      <h2 id="workspace-heading" className="text-sm font-semibold tracking-tight">
        Workspace
      </h2>

      <KillSwitch paused={sendingPaused} />
      <WorkspaceForm postalAddress={postalAddress} timezone={timezone} />
    </section>
  );
}

/**
 * §3.3: "A global kill switch that halts all sending, respected by the worker
 * within one tick."
 *
 * A button rather than a toggle. A switch invites a mis-click, and this one
 * stops every campaign in the workspace; a button that says what it is about to
 * do cannot be flipped by accident. It is deliberately the first thing on the
 * page — when an operator needs it, they need it in one second.
 */
function KillSwitch({ paused }: { paused: boolean }): React.JSX.Element {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  function toggle(): void {
    setError(null);
    startTransition(async () => {
      const result = await setKillSwitchAction({ paused: !paused });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      router.refresh();
    });
  }

  return (
    <div
      className={`flex flex-col gap-3 rounded-lg border p-4 sm:flex-row sm:items-center sm:justify-between ${
        paused ? "border-destructive/50 bg-destructive/5" : "border-border"
      }`}
    >
      <div className="flex flex-col gap-1">
        <p className="text-sm font-medium">
          {paused ? "Sending is paused" : "Sending is active"}
        </p>
        <p className="max-w-prose text-xs text-muted-foreground">
          {paused
            ? "Nothing is going out. Queued messages still run, find the switch thrown, and are recorded as skipped with a reason — so you can see exactly what did not send."
            : "The kill switch stops every campaign in this workspace. The worker checks it before each send, so it takes effect within one tick."}
        </p>
        {error ? (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </div>

      <Button
        type="button"
        variant={paused ? "default" : "destructive"}
        onClick={toggle}
        disabled={pending}
        className="shrink-0"
      >
        {pending ? "Saving…" : paused ? "Resume sending" : "Pause all sending"}
      </Button>
    </div>
  );
}

/**
 * §3.2: "Physical postal address in the footer (required by CAN-SPAM)."
 *
 * Sending is blocked outright without it — `composeEmail` refuses to build a
 * message — so the empty state is an alert rather than a placeholder.
 */
function WorkspaceForm({
  postalAddress,
  timezone,
}: {
  postalAddress: string | null;
  timezone: string;
}): React.JSX.Element {
  const router = useRouter();
  const addressId = useId();
  const timezoneId = useId();
  const addressHintId = `${addressId}-hint`;
  const timezoneHintId = `${timezoneId}-hint`;

  const [address, setAddress] = useState(postalAddress ?? "");
  const [zone, setZone] = useState(timezone);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [pending, startTransition] = useTransition();

  function submit(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    setError(null);
    setSaved(false);

    startTransition(async () => {
      const result = await updateWorkspaceSendingAction({
        postalAddress: address,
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
    <form
      onSubmit={submit}
      className="flex flex-col gap-4 rounded-lg border border-border p-4"
    >
      {!postalAddress ? (
        <Alert variant="destructive">
          <AlertTitle>No postal address — sending is blocked</AlertTitle>
          <AlertDescription>
            CAN-SPAM requires a physical address in every marketing email. Nothing will
            send until this is filled in.
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="flex flex-col gap-1.5">
        <Label htmlFor={addressId}>Postal address</Label>
        <Textarea
          id={addressId}
          value={address}
          onChange={(event) => setAddress(event.target.value)}
          rows={3}
          required
          aria-describedby={addressHintId}
          aria-invalid={error !== null ? true : undefined}
          placeholder={"Acme Ltd\n12 Example Street\nLondon EC1A 1AA\nUnited Kingdom"}
        />
        <span id={addressHintId} className="text-xs text-muted-foreground">
          Appears in the footer of every email you send. A registered office or PO box is
          fine; it has to be somewhere post reaches you.
        </span>
      </div>

      <div className="flex flex-col gap-1.5">
        <Label htmlFor={timezoneId}>Workspace time zone</Label>
        <Input
          id={timezoneId}
          value={zone}
          onChange={(event) => setZone(event.target.value)}
          required
          aria-describedby={timezoneHintId}
          placeholder="Europe/London"
        />
        <span id={timezoneHintId} className="text-xs text-muted-foreground">
          An IANA name. Used as the default for new mailboxes; each mailbox can override
          it, and a lead&rsquo;s own zone wins over both when it is known.
        </span>
      </div>

      <div className="flex items-center gap-3">
        <Button type="submit" disabled={pending}>
          {pending ? "Saving…" : "Save"}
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
