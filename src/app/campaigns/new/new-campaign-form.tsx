"use client";

import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { createCampaignAction } from "@/server/campaigns/actions";

export interface MailboxOption {
  id: string;
  email: string;
  status: "healthy" | "degraded" | "disconnected";
}

const SELECT_CLASS =
  "h-8 w-full rounded-md border border-border bg-transparent px-2 text-sm focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none";

export function NewCampaignForm({
  mailboxes,
}: {
  mailboxes: MailboxOption[];
}): React.JSX.Element {
  const router = useRouter();
  const nameId = useId();
  const mailboxId = useId();

  const [name, setName] = useState("");
  // Pre-selected when there is exactly one mailbox, which is the single-operator
  // case §1 designs for. With two, choosing is the operator's decision — the
  // prospect sees whichever identity is picked.
  const [mailbox, setMailbox] = useState(
    mailboxes.length === 1 ? (mailboxes[0]?.id ?? "") : "",
  );
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function submit(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    setError(null);

    startTransition(async () => {
      const result = await createCampaignAction({
        name,
        mailboxId: mailbox === "" ? null : mailbox,
      });

      if (!result.ok) {
        setError(result.error);
        return;
      }
      router.push(`/campaigns/${result.data.campaignId}`);
    });
  }

  return (
    <form
      onSubmit={submit}
      className="flex max-w-2xl flex-col gap-4 rounded-lg border border-border p-4"
    >
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={nameId}>Name</Label>
        <Input
          id={nameId}
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Shopify stores, Bangalore"
          maxLength={120}
          required
          autoFocus
        />
        <span className="text-xs text-muted-foreground">
          For you, not the prospect. Name it after the segment so the analytics read
          properly later.
        </span>
      </div>

      <div className="flex flex-col gap-1.5">
        <Label htmlFor={mailboxId}>Sends from</Label>
        <select
          id={mailboxId}
          value={mailbox}
          onChange={(event) => setMailbox(event.target.value)}
          className={SELECT_CLASS}
        >
          <option value="">Choose later</option>
          {mailboxes.map((option) => (
            <option key={option.id} value={option.id}>
              {option.email}
              {option.status === "healthy" ? "" : ` — ${option.status}`}
            </option>
          ))}
        </select>
        <span className="text-xs text-muted-foreground">
          {mailboxes.length === 0
            ? "No mailbox is connected yet. You can create the campaign now, but it cannot be activated until one is."
            : "The campaign cannot be activated without one, and every send counts against that mailbox's daily cap."}
        </span>
      </div>

      <div className="flex items-center gap-3">
        <Button type="submit" disabled={pending || name.trim().length === 0}>
          {pending ? "Creating…" : "Create campaign"}
        </Button>
        {error ? (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </div>
    </form>
  );
}
