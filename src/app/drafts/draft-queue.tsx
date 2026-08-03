"use client";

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
import type { DraftRow } from "@/server/db/queries/generations";
import { sendDraftAction } from "@/server/sending/actions";

/**
 * The review queue's interactive half — `PLAN.md` §8 Phase 4.
 *
 * Two panes: a dense list on the left, the selected draft on the right. §7's
 * density rule applies to the list ("compact row height, no avatars"), while
 * the right pane is deliberately roomy — it is the only place in the app where
 * the operator reads prose rather than scans a table.
 */

type Filter = "pending" | "all";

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
      ? record.missingContext.filter((entry): entry is string => typeof entry === "string")
      : [],
    resolvedConfidence: asString("resolvedConfidence"),
    gateTier: asString("gateTier"),
    error: typeof record.error === "string" ? record.error : null,
    approvedSubject:
      typeof record.approvedSubject === "string" ? record.approvedSubject : null,
    approvedBody: typeof record.approvedBody === "string" ? record.approvedBody : null,
  };
}

function leadName(draft: DraftRow): string {
  const name = [draft.firstName, draft.lastName].filter(Boolean).join(" ").trim();
  return name || draft.email || "Unnamed lead";
}

export function DraftQueue({ drafts }: { drafts: DraftRow[] }): React.JSX.Element {
  const [filter, setFilter] = useState<Filter>("pending");
  const [selectedId, setSelectedId] = useState<string | null>(
    drafts[0]?.generationId ?? null,
  );

  const visible = useMemo(
    () => (filter === "pending" ? drafts.filter((d) => d.accepted === null) : drafts),
    [drafts, filter],
  );

  const selected =
    drafts.find((draft) => draft.generationId === selectedId) ?? visible[0] ?? null;

  const pendingCount = drafts.filter((draft) => draft.accepted === null).length;

  return (
    <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
      <section
        aria-label="Draft queue"
        className="flex w-full shrink-0 flex-col gap-2 lg:w-96"
      >
        <div role="group" aria-label="Filter drafts" className="flex items-center gap-1">
          <FilterButton
            active={filter === "pending"}
            onClick={() => setFilter("pending")}
            label={`Waiting (${pendingCount})`}
          />
          <FilterButton
            active={filter === "all"}
            onClick={() => setFilter("all")}
            label={`All (${drafts.length})`}
          />
        </div>

        <ul className="flex flex-col divide-y divide-border overflow-hidden rounded-lg border border-border">
          {visible.length === 0 ? (
            <li className="px-3 py-8 text-center text-sm text-muted-foreground">
              Nothing waiting. Every draft has been reviewed.
            </li>
          ) : (
            visible.map((draft) => {
              const output = readOutput(draft.output);
              const active = draft.generationId === selected?.generationId;

              return (
                <li key={draft.generationId}>
                  <button
                    type="button"
                    onClick={() => setSelectedId(draft.generationId)}
                    aria-current={active ? "true" : undefined}
                    className={cn(
                      "flex w-full flex-col gap-1 px-3 py-2 text-left transition-colors",
                      active ? "bg-secondary" : "hover:bg-muted",
                    )}
                  >
                    <span className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium">
                        {leadName(draft)}
                      </span>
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
                  </button>
                </li>
              );
            })
          )}
        </ul>
      </section>

      <section aria-label="Selected draft" className="min-w-0 flex-1">
        {selected ? (
          <DraftDetail key={selected.generationId} draft={selected} />
        ) : (
          <p className="rounded-lg border border-dashed border-border px-6 py-16 text-center text-sm text-muted-foreground">
            Select a draft to review it.
          </p>
        )}
      </section>
    </div>
  );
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
        <h2 className="text-sm font-semibold">{leadName(draft)}</h2>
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
          <h2 className="truncate text-sm font-semibold">{leadName(draft)}</h2>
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
              () => acceptDraftAction({ generationId: draft.generationId, subject, body }),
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
          The manual send path — Phase 6's `enrollment.tick` is what will create
          messages in volume. Only offered once the draft is approved, because
          the worker sends whatever is queued and "approve" is the step where a
          person takes responsibility for the words.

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
