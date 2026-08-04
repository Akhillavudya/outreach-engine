"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState, useTransition } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Textarea } from "@/components/ui/textarea";
import { editDistance } from "@/lib/diff";
import { cn } from "@/lib/utils";
import {
  acceptDraftAction,
  addContextAction,
  rejectDraftAction,
} from "@/server/ai/actions";
import { approveAndSendAction, skipStepAction } from "@/server/campaigns/actions";
import type { PendingApproval } from "@/server/db/queries/campaigns";
import type { DraftRow } from "@/server/db/queries/generations";
import { sendDraftAction } from "@/server/sending/actions";

/**
 * The review queue — `PLAN.md` §8 Phase 4, extended by Phase 6.
 *
 * Two panes: a dense list on the left, the selected draft on the right. §7's
 * density rule applies to the list ("compact row height, no avatars"), while
 * the right pane is deliberately roomy — it is the only place in the app where
 * the operator reads prose rather than scans a table.
 *
 * Phase 6 puts a second kind of thing in the same queue: a sequence step its
 * campaign is holding for approval. They share a screen because they are the
 * same job — read the words, then decide — and splitting them would give the
 * operator two inboxes to forget.
 */

type Tab = "all" | "generation" | "sequence";

/**
 * One row of the queue. Discriminated rather than flattened, because the two
 * sides genuinely differ: a generation is approved or rejected and *may* then
 * be sent, while a sequence step is approved *and* sent in one action, or
 * skipped so the sequence carries on without it.
 */
export type QueueItem =
  | { kind: "generation"; id: string; draft: DraftRow }
  | { kind: "sequence"; id: string; approval: PendingApproval };

interface ParsedOutput {
  subject: string;
  body: string;
  personalisationHook: string;
  missingContext: string[];
  resolvedConfidence: string;
  gateTier: string;
  error: string | null;
  approvedSubject: string | null;
  approvedBody: string | null;
}

/** The `output` column is jsonb, so it arrives as `unknown` and stays that way. */
function readOutput(value: unknown): ParsedOutput {
  const record =
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};

  const asString = (key: string): string =>
    typeof record[key] === "string" ? record[key] : "";

  return {
    subject: asString("subject"),
    body: asString("body"),
    personalisationHook: asString("personalisationHook"),
    missingContext: Array.isArray(record.missingContext)
      ? record.missingContext.filter(
          (entry): entry is string => typeof entry === "string",
        )
      : [],
    resolvedConfidence: asString("resolvedConfidence"),
    gateTier: asString("gateTier"),
    error: typeof record.error === "string" ? record.error : null,
    approvedSubject:
      typeof record.approvedSubject === "string" ? record.approvedSubject : null,
    approvedBody: typeof record.approvedBody === "string" ? record.approvedBody : null,
  };
}

function personName(parts: {
  firstName: string | null;
  lastName: string | null;
  email: string | null;
}): string {
  const name = [parts.firstName, parts.lastName].filter(Boolean).join(" ").trim();
  return name || parts.email || "Unnamed lead";
}

export function DraftQueue({
  generations,
  sequences,
}: {
  generations: DraftRow[];
  sequences: PendingApproval[];
}): React.JSX.Element {
  const [tab, setTab] = useState<Tab>("all");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const items = useMemo<QueueItem[]>(
    () => [
      // Sequence steps first, oldest first: each one is a send the campaign has
      // already scheduled and is now holding. A generation has no clock on it.
      ...sequences.map<QueueItem>((approval) => ({
        kind: "sequence",
        id: approval.messageId,
        approval,
      })),
      ...generations.map<QueueItem>((draft) => ({
        kind: "generation",
        id: draft.generationId,
        draft,
      })),
    ],
    [generations, sequences],
  );

  const visible = useMemo(
    () => (tab === "all" ? items : items.filter((item) => item.kind === tab)),
    [items, tab],
  );

  const selected =
    visible.find((item) => `${item.kind}:${item.id}` === selectedKey) ??
    visible[0] ??
    null;

  return (
    <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
      <section
        aria-label="Draft queue"
        className="flex w-full shrink-0 flex-col gap-2 lg:w-96"
      >
        <div role="group" aria-label="Filter drafts" className="flex items-center gap-1">
          <FilterButton
            active={tab === "all"}
            onClick={() => setTab("all")}
            label={`All (${items.length})`}
          />
          <FilterButton
            active={tab === "generation"}
            onClick={() => setTab("generation")}
            label={`AI drafts (${generations.length})`}
          />
          <FilterButton
            active={tab === "sequence"}
            onClick={() => setTab("sequence")}
            label={`Sequences (${sequences.length})`}
          />
        </div>

        <ul className="flex flex-col divide-y divide-border overflow-hidden rounded-lg border border-border">
          {visible.length === 0 ? (
            <li className="px-3 py-8 text-center text-sm text-muted-foreground">
              {tab === "sequence"
                ? "No sequence steps are waiting for approval."
                : "Nothing waiting. Every draft has been reviewed."}
            </li>
          ) : (
            visible.map((item) => {
              const key = `${item.kind}:${item.id}`;
              const active =
                selected !== null && key === `${selected.kind}:${selected.id}`;

              return (
                <li key={key}>
                  <button
                    type="button"
                    onClick={() => setSelectedKey(key)}
                    aria-current={active ? "true" : undefined}
                    className={cn(
                      "flex w-full flex-col gap-1 px-3 py-2 text-left transition-colors",
                      active ? "bg-secondary" : "hover:bg-muted",
                    )}
                  >
                    {item.kind === "generation" ? (
                      <GenerationRow draft={item.draft} />
                    ) : (
                      <SequenceRow approval={item.approval} />
                    )}
                  </button>
                </li>
              );
            })
          )}
        </ul>

        <p className="px-1 text-xs text-muted-foreground">
          LinkedIn and WhatsApp steps are never here — the system cannot send those, so
          they wait on{" "}
          <Link href="/tasks" className="text-primary underline-offset-4 hover:underline">
            Tasks
          </Link>{" "}
          with a copy button instead.
        </p>
      </section>

      <section aria-label="Selected draft" className="min-w-0 flex-1">
        {selected === null ? (
          <p className="rounded-lg border border-dashed border-border px-6 py-16 text-center text-sm text-muted-foreground">
            Select a draft to review it.
          </p>
        ) : selected.kind === "generation" ? (
          <DraftDetail key={selected.id} draft={selected.draft} />
        ) : (
          <SequenceDetail key={selected.id} approval={selected.approval} />
        )}
      </section>
    </div>
  );
}

function GenerationRow({ draft }: { draft: DraftRow }): React.JSX.Element {
  const output = readOutput(draft.output);

  return (
    <>
      <span className="flex items-center gap-2">
        <span className="truncate text-sm font-medium">{personName(draft)}</span>
        <ConfidenceBadge output={output} accepted={draft.accepted} />
      </span>
      <span className="truncate font-mono text-xs text-muted-foreground">
        {draft.companyName ?? "—"}
      </span>
      <span className="truncate text-xs text-muted-foreground">
        {output.error
          ? "Generation failed"
          : output.personalisationHook || output.subject || "—"}
      </span>
    </>
  );
}

function SequenceRow({ approval }: { approval: PendingApproval }): React.JSX.Element {
  return (
    <>
      <span className="flex items-center gap-2">
        <span className="truncate text-sm font-medium">{personName(approval)}</span>
        <Badge variant="outline" className="font-mono text-[10px]">
          ⏸ holding
        </Badge>
      </span>
      <span className="truncate font-mono text-xs text-muted-foreground">
        {approval.campaignName ?? "—"} · {stepLabel(approval)}
      </span>
      <span className="truncate text-xs text-muted-foreground">
        {approval.subject || "No subject"}
      </span>
    </>
  );
}

/** "step 2 of 4", or "step 2" when the campaign's steps could not be counted. */
function stepLabel(approval: PendingApproval): string {
  if (approval.stepIndex === null) return "step —";
  const position = approval.stepIndex + 1;
  return approval.stepCount > 0
    ? `step ${position} of ${approval.stepCount}`
    : `step ${position}`;
}

function FilterButton({
  active,
  onClick,
  label,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
}): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "rounded-md px-2 py-1 font-mono text-xs transition-colors",
        active
          ? "bg-secondary text-secondary-foreground"
          : "text-muted-foreground hover:bg-muted hover:text-foreground",
      )}
    >
      {label}
    </button>
  );
}

/**
 * §7: "never colour alone, always colour plus a glyph or label."
 */
function ConfidenceBadge({
  output,
  accepted,
}: {
  output: ParsedOutput;
  accepted: boolean | null;
}): React.JSX.Element | null {
  if (output.error) {
    return (
      <Badge variant="destructive" className="font-mono text-[10px]">
        ✕ failed
      </Badge>
    );
  }
  if (accepted === true) {
    return (
      <Badge variant="secondary" className="font-mono text-[10px]">
        ✓ approved
      </Badge>
    );
  }
  if (accepted === false) {
    return (
      <Badge variant="outline" className="font-mono text-[10px]">
        — rejected
      </Badge>
    );
  }
  return output.resolvedConfidence === "high" ? (
    <Badge variant="secondary" className="font-mono text-[10px]">
      ● ready
    </Badge>
  ) : (
    <Badge variant="outline" className="font-mono text-[10px]">
      ▲ needs context
    </Badge>
  );
}

/* -------------------------------------------------------------------------
 * A sequence step held for approval
 * ---------------------------------------------------------------------- */

/**
 * Phase 6's half of the queue.
 *
 * "Approve and send" is one action rather than two because the step is already
 * scheduled — the campaign decided when it goes out, and the only open question
 * is whether these are the right words. Every send rule still applies
 * afterwards: suppression, the daily cap, the warm-up ramp and the sending
 * window are enforced inside `message.send`, immediately before the Gmail call.
 */
function SequenceDetail({ approval }: { approval: PendingApproval }): React.JSX.Element {
  const router = useRouter();
  const [subject, setSubject] = useState(approval.subject ?? "");
  const [body, setBody] = useState(approval.bodyText ?? "");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmSkip, setConfirmSkip] = useState(false);
  const [pending, startTransition] = useTransition();

  const empty = subject.trim().length === 0 || body.trim().length === 0;

  function run(
    action: () => Promise<
      { ok: true; data: { message: string } } | { ok: false; error: string }
    >,
  ): void {
    setMessage(null);
    setError(null);
    startTransition(async () => {
      const result = await action();
      setConfirmSkip(false);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setMessage(result.data.message);
      router.refresh();
    });
  }

  return (
    <div className="flex flex-col gap-4 rounded-lg border border-border p-4">
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="min-w-0">
          <h2 className="truncate text-sm font-semibold">
            <Link
              href={`/leads?lead=${approval.leadId}`}
              className="underline-offset-4 hover:underline"
            >
              {personName(approval)}
            </Link>
          </h2>
          <p className="truncate font-mono text-xs text-muted-foreground">
            {approval.companyName ?? "—"}
          </p>
        </div>
        <p className="font-mono text-[11px] text-muted-foreground">
          {approval.campaignId ? (
            <Link
              href={`/campaigns/${approval.campaignId}`}
              className="text-primary underline-offset-4 hover:underline"
            >
              {approval.campaignName ?? "campaign"}
            </Link>
          ) : (
            (approval.campaignName ?? "—")
          )}{" "}
          · {stepLabel(approval)}
          {approval.aiGenerationId ? " · written by AI" : ""}
        </p>
      </header>

      <Separator />

      <div className="flex flex-col gap-2">
        <Label htmlFor={`seq-subject-${approval.messageId}`} className="text-xs">
          Subject
        </Label>
        <Input
          id={`seq-subject-${approval.messageId}`}
          value={subject}
          onChange={(event) => setSubject(event.target.value)}
          className="font-mono text-sm"
        />
      </div>

      <div className="flex flex-col gap-2">
        <Label htmlFor={`seq-body-${approval.messageId}`} className="text-xs">
          Body
        </Label>
        <Textarea
          id={`seq-body-${approval.messageId}`}
          value={body}
          onChange={(event) => setBody(event.target.value)}
          rows={14}
          className="text-sm leading-relaxed"
        />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          disabled={pending || empty}
          onClick={() =>
            run(() =>
              approveAndSendAction({
                messageId: approval.messageId,
                subject,
                bodyText: body,
              }),
            )
          }
        >
          Approve and send
        </Button>
        <Button
          type="button"
          variant={confirmSkip ? "destructive" : "outline"}
          disabled={pending}
          onClick={() => {
            if (!confirmSkip) {
              setConfirmSkip(true);
              return;
            }
            run(() => skipStepAction({ messageId: approval.messageId }));
          }}
        >
          {confirmSkip ? "Confirm skip" : "Skip this step"}
        </Button>
      </div>

      {confirmSkip ? (
        <p role="alert" className="text-xs text-muted-foreground">
          This message is never sent, and the sequence carries on — the next step is
          scheduled from now rather than from a send that did not happen.
        </p>
      ) : null}

      <div aria-live="polite" className="min-h-5">
        {message ? <p className="text-xs text-muted-foreground">{message}</p> : null}
        {error ? (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------
 * A one-off AI generation
 * ---------------------------------------------------------------------- */

function DraftDetail({ draft }: { draft: DraftRow }): React.JSX.Element {
  const output = readOutput(draft.output);
  const [subject, setSubject] = useState(output.approvedSubject ?? output.subject);
  const [body, setBody] = useState(output.approvedBody ?? output.body);
  const [notes, setNotes] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  // Shown live so the operator can see how far they have moved from the draft —
  // the same number §6 tracks across versions to decide when a prompt is tired.
  const distance =
    editDistance(output.subject, subject) + editDistance(output.body, body);

  const blocked = output.resolvedConfidence !== "high";

  function run(action: () => Promise<{ ok: boolean; error?: string }>, success: string) {
    setMessage(null);
    setError(null);
    startTransition(async () => {
      const result = await action();
      if (result.ok) setMessage(success);
      else setError(result.error ?? "That did not work.");
    });
  }

  if (output.error) {
    return (
      <div className="rounded-lg border border-border p-4">
        <h2 className="text-sm font-semibold">{personName(draft)}</h2>
        <p className="mt-2 text-sm text-destructive">
          This generation failed: {output.error}
        </p>
        <p className="mt-2 text-xs text-muted-foreground">
          The tokens it spent are still recorded in Usage. Generate again from the lead.
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4 rounded-lg border border-border p-4">
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="min-w-0">
          <h2 className="truncate text-sm font-semibold">{personName(draft)}</h2>
          <p className="truncate font-mono text-xs text-muted-foreground">
            {[draft.title, draft.companyName].filter(Boolean).join(" · ") || "—"}
          </p>
        </div>
        <p className="font-mono text-[11px] text-muted-foreground">
          {draft.promptName ? `${draft.promptName} v${draft.promptVersion}` : "—"} ·{" "}
          {draft.inputTokens + draft.outputTokens} tok · ${draft.costUsd}
        </p>
      </header>

      {output.personalisationHook ? (
        <p className="rounded-md bg-muted px-3 py-2 text-xs">
          <span className="font-mono text-muted-foreground">hook:</span>{" "}
          {output.personalisationHook}
        </p>
      ) : null}

      {blocked ? (
        <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/50 p-3">
          <p className="text-xs font-medium">
            ▲ Not sendable — nothing specific enough about this business.
          </p>
          {output.missingContext.length > 0 ? (
            <ul className="list-disc pl-4 text-xs text-muted-foreground">
              {output.missingContext.map((entry) => (
                <li key={entry}>{entry}</li>
              ))}
            </ul>
          ) : null}

          <Label htmlFor={`notes-${draft.generationId}`} className="mt-1 text-xs">
            Add something specific about them
          </Label>
          <Textarea
            id={`notes-${draft.generationId}`}
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
            rows={3}
            placeholder="What they actually sell, a tool they use, something they posted — anything you would mention if you met them."
            className="text-sm"
          />
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              disabled={pending || notes.trim().length === 0}
              onClick={() =>
                run(
                  () =>
                    addContextAction({
                      leadId: draft.leadId,
                      notes,
                      regenerate: true,
                    }),
                  "Context saved and the draft was rewritten. Reload to see it.",
                )
              }
            >
              Save and rewrite
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={pending || notes.trim().length === 0}
              onClick={() =>
                run(
                  () => addContextAction({ leadId: draft.leadId, notes }),
                  "Context saved.",
                )
              }
            >
              Save only
            </Button>
          </div>
        </div>
      ) : null}

      <Separator />

      <div className="flex flex-col gap-2">
        <Label htmlFor={`subject-${draft.generationId}`} className="text-xs">
          Subject
        </Label>
        <Input
          id={`subject-${draft.generationId}`}
          value={subject}
          onChange={(event) => setSubject(event.target.value)}
          className="font-mono text-sm"
        />
      </div>

      <div className="flex flex-col gap-2">
        <Label htmlFor={`body-${draft.generationId}`} className="text-xs">
          Body
        </Label>
        <Textarea
          id={`body-${draft.generationId}`}
          value={body}
          onChange={(event) => setBody(event.target.value)}
          rows={14}
          className="text-sm leading-relaxed"
        />
        <p className="font-mono text-[11px] text-muted-foreground">
          {distance === 0
            ? "unedited"
            : `${distance} character${distance === 1 ? "" : "s"} changed`}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          disabled={pending || subject.trim().length === 0 || body.trim().length === 0}
          onClick={() =>
            run(
              () =>
                acceptDraftAction({ generationId: draft.generationId, subject, body }),
              "Approved.",
            )
          }
        >
          Approve
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={pending}
          onClick={() =>
            run(
              () => rejectDraftAction({ generationId: draft.generationId }),
              "Rejected.",
            )
          }
        >
          Reject
        </Button>
        {/*
          The manual send path, for a draft that is not part of a sequence — a
          sequence step is sent by "Approve and send" above. Only offered once
          the draft is approved, because the worker sends whatever is queued and
          "approve" is the step where a person takes responsibility for the
          words.

          It queues rather than sends: every rule in §3.3 — kill switch,
          suppression, cap, warm-up, window — is applied by the worker
          immediately before the API call, so this button cannot bypass any of
          them and does not pretend to know the outcome.
        */}
        {draft.accepted === true ? (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={pending || !draft.email}
            onClick={() =>
              run(
                () => sendDraftAction({ generationId: draft.generationId }),
                "Queued. The worker sends it inside the mailbox's window, spaced from the last send.",
              )
            }
          >
            {draft.email ? "Send" : "No email address"}
          </Button>
        ) : null}
        {draft.accepted !== null ? (
          <span className="font-mono text-[11px] text-muted-foreground">
            already {draft.accepted ? "approved" : "rejected"}
            {draft.editDistance ? ` · ${draft.editDistance} edited` : ""}
          </span>
        ) : null}
      </div>

      <div aria-live="polite" className="min-h-5">
        {message ? <p className="text-xs text-muted-foreground">{message}</p> : null}
        {error ? <p className="text-xs text-destructive">{error}</p> : null}
      </div>
    </div>
  );
}
