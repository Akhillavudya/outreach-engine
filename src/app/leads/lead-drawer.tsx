"use client";

import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuNote,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { generateDraftAction } from "@/server/ai/actions";
import {
  getLeadDetailAction,
  setLeadTagsAction,
  updateLeadAction,
  type LeadDetailPayload,
} from "@/server/leads/grid-actions";
import type { LeadFacets } from "@/server/leads/query";

import { StageChip, TagChip, fullName, stageLabel } from "./chips";
import { Timeline } from "./timeline";

/**
 * The lead detail drawer — `PLAN.md` §8 Phase 3.
 *
 * A drawer rather than a page, so the grid stays behind it: the operator's job
 * is working *through* a list, and a full navigation loses their place in it
 * every time they look at someone.
 *
 * It is still addressable. The open lead is a `?lead=` parameter, so the back
 * button closes it and a link to one prospect can be sent to someone else —
 * which a purely local piece of state could not do.
 */

/** Stages an operator may set by hand. Mirrors `bulkSetStage`'s list. */
const SETTABLE_STAGES = [
  "new",
  "researching",
  "ready",
  "contacted",
  "replied",
  "positive",
  "meeting_scheduled",
  "won",
  "lost",
] as const;

export function LeadDrawer({
  leadId,
  facets,
  owners,
  onClose,
  onNavigate,
}: {
  leadId: string | null;
  facets: LeadFacets;
  owners: { id: string; name: string | null; email: string }[];
  onClose: () => void;
  /** `j`/`k` keep working with the drawer open. */
  onNavigate: (direction: -1 | 1) => void;
}): React.JSX.Element {
  return (
    <Dialog open={leadId !== null} onOpenChange={(open) => !open && onClose()}>
      {/* Keyed on the lead, so moving to the next one remounts rather than
          clearing state in an effect. Without this, the previous prospect's
          timeline would sit under the new prospect's name until the fetch
          returned — and clearing it on the way would be a cascading render. */}
      {leadId ? (
        <DrawerBody
          key={leadId}
          leadId={leadId}
          facets={facets}
          owners={owners}
          onClose={onClose}
          onNavigate={onNavigate}
        />
      ) : null}
    </Dialog>
  );
}

function DrawerBody({
  leadId,
  facets,
  owners,
  onClose,
  onNavigate,
}: {
  leadId: string;
  facets: LeadFacets;
  owners: { id: string; name: string | null; email: string }[];
  onClose: () => void;
  onNavigate: (direction: -1 | 1) => void;
}): React.JSX.Element {
  const router = useRouter();
  const [payload, setPayload] = useState<LeadDetailPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [, startTransition] = useTransition();
  const [drafting, startDrafting] = useTransition();
  const [draftResult, setDraftResult] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      const result = await getLeadDetailAction(leadId);
      if (cancelled) return;
      if (result.ok) setPayload(result.data);
      else setError(result.error);
    })();

    return () => {
      cancelled = true;
    };
  }, [leadId]);

  const apply = (patch: Parameters<typeof updateLeadAction>[1]): void => {
    startTransition(async () => {
      const result = await updateLeadAction(leadId, patch);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      const refreshed = await getLeadDetailAction(leadId);
      if (refreshed.ok) setPayload(refreshed.data);
      router.refresh();
    });
  };

  const lead = payload?.lead;

  return (
    <DialogContent
      showCloseButton={false}
      onKeyDown={(event) => {
        // The two navigation keys keep working inside the drawer, so the
        // operator can walk a filtered list without closing it each time.
        // Guarded on the target so they still type `j` into the notes field.
        const target = event.target as HTMLElement;
        if (target.closest("input, textarea, [contenteditable]")) return;
        if (event.key === "j") {
          event.preventDefault();
          onNavigate(1);
        }
        if (event.key === "k") {
          event.preventDefault();
          onNavigate(-1);
        }
      }}
      className="top-0 right-0 bottom-0 left-auto flex h-full max-h-full w-full max-w-full translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-none p-0 ring-0 sm:max-w-xl"
    >
      {error ? (
        <div className="flex flex-col gap-3 p-4">
          <DialogTitle>That lead could not be opened</DialogTitle>
          <DialogDescription>{error}</DialogDescription>
          <Button variant="outline" onClick={onClose}>
            Back to the list
          </Button>
        </div>
      ) : !lead ? (
        <div className="flex flex-col gap-4 p-4">
          <DialogTitle className="sr-only">Loading lead</DialogTitle>
          <Skeleton className="h-6 w-48" />
          <Skeleton className="h-4 w-64" />
          <Separator />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-5/6" />
          <Skeleton className="h-4 w-4/6" />
        </div>
      ) : (
        <>
          <DialogHeader className="gap-2 border-b border-border p-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 flex-col gap-1">
                <DialogTitle className="truncate text-base">{fullName(lead)}</DialogTitle>
                <DialogDescription className="truncate text-xs">
                  {[lead.title, lead.companyName].filter(Boolean).join(" · ") ||
                    "No title or company recorded"}
                </DialogDescription>
              </div>
              <Button variant="ghost" size="sm" onClick={onClose} aria-label="Close">
                Close
              </Button>
            </div>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <StageChip stage={lead.stage} />
              {lead.doNotContact ? (
                <Badge variant="destructive">
                  <span aria-hidden="true">⊘</span>&nbsp;do not contact
                </Badge>
              ) : null}
              {lead.email ? <CopyableEmail email={lead.email} /> : null}
              {lead.linkedinUrl ? (
                <a
                  href={lead.linkedinUrl}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="inline-flex items-center gap-1 text-xs text-primary underline-offset-4 hover:underline"
                >
                  LinkedIn
                  <ExternalLinkIcon aria-hidden="true" className="size-3" />
                </a>
              ) : null}
            </div>
          </DialogHeader>

          <div className="flex flex-wrap items-center gap-2 border-b border-border p-3">
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button variant="outline" size="sm">
                    Stage: {stageLabel(lead.stage)}
                  </Button>
                }
              />
              <DropdownMenuContent align="start">
                {SETTABLE_STAGES.map((stage) => (
                  <DropdownMenuItem key={stage} onClick={() => apply({ stage })}>
                    {stageLabel(stage)}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>

            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button variant="outline" size="sm">
                    Tags
                  </Button>
                }
              />
              <DropdownMenuContent
                align="start"
                className="max-h-72 w-52 overflow-y-auto"
              >
                {facets.tags.length === 0 ? (
                  <DropdownMenuNote>No tags in this workspace yet.</DropdownMenuNote>
                ) : (
                  facets.tags.map((tag) => {
                    const on = lead.tags.some((entry) => entry.id === tag.id);
                    return (
                      <DropdownMenuCheckboxItem
                        key={tag.id}
                        checked={on}
                        onCheckedChange={() => {
                          startTransition(async () => {
                            await setLeadTagsAction(
                              lead.id,
                              on ? [] : [tag.id],
                              on ? [tag.id] : [],
                            );
                            const refreshed = await getLeadDetailAction(lead.id);
                            if (refreshed.ok) setPayload(refreshed.data);
                            router.refresh();
                          });
                        }}
                      >
                        <span
                          aria-hidden="true"
                          className="size-2 shrink-0 rounded-full"
                          style={{ backgroundColor: tag.color }}
                        />
                        {tag.name}
                      </DropdownMenuCheckboxItem>
                    );
                  })
                )}
              </DropdownMenuContent>
            </DropdownMenu>

            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button variant="outline" size="sm">
                    Owner: {lead.ownerName ?? "nobody"}
                  </Button>
                }
              />
              <DropdownMenuContent align="start">
                <DropdownMenuItem onClick={() => apply({ ownerId: null })}>
                  Nobody
                </DropdownMenuItem>
                {owners.map((owner) => (
                  <DropdownMenuItem
                    key={owner.id}
                    onClick={() => apply({ ownerId: owner.id })}
                  >
                    {owner.name ?? owner.email}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>

            <Button
              variant={lead.doNotContact ? "outline" : "ghost"}
              size="sm"
              onClick={() => apply({ doNotContact: !lead.doNotContact })}
            >
              {lead.doNotContact ? "Allow contact" : "Do not contact"}
            </Button>

            {/* Phase 4. Disabled for a suppressed contact rather than hidden,
                so the reason is visible rather than mysterious. */}
            <Button
              variant="outline"
              size="sm"
              disabled={drafting || lead.doNotContact}
              title={
                lead.doNotContact
                  ? "This contact is marked do-not-contact."
                  : undefined
              }
              onClick={() =>
                startDrafting(async () => {
                  setDraftResult(null);
                  const result = await generateDraftAction({ leadId: lead.id });
                  setDraftResult(
                    !result.ok
                      ? result.error
                      : result.status === "generated"
                        ? "Draft written — see Drafts."
                        : `Not enough to go on. ${result.missingContext.join(" ")}`,
                  );
                })
              }
            >
              {drafting ? "Drafting…" : "Draft email"}
            </Button>
          </div>

          {draftResult ? (
            <p
              aria-live="polite"
              className="border-b border-border px-4 py-2 text-xs text-muted-foreground"
            >
              {draftResult}
            </p>
          ) : null}

          <div className="flex-1 overflow-y-auto">
            {lead.tags.length > 0 ? (
              <div className="flex flex-wrap gap-1.5 px-4 pt-3">
                {lead.tags.map((tag) => (
                  <TagChip key={tag.id} name={tag.name} color={tag.color} />
                ))}
              </div>
            ) : null}

            <section aria-labelledby="provenance" className="flex flex-col gap-2 p-4">
              <h3
                id="provenance"
                className="text-xs font-medium tracking-tight text-muted-foreground"
              >
                Where this contact came from
              </h3>
              {/* §3.2: "If you cannot say where a contact came from, you
                    cannot defend the send." It is on the screen for the same
                    reason the columns are NOT NULL. */}
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
                <Field label="Source" value={lead.source} />
                {lead.sourceDetail ? (
                  <Field label="Detail" value={lead.sourceDetail} />
                ) : null}
                <Field
                  label="Lawful basis"
                  value={lead.consentBasis.replace(/_/g, " ")}
                />
                <Field
                  label="Acquired"
                  value={new Date(lead.acquiredAt).toLocaleString()}
                />
                <Field label="Email status" value={lead.emailStatus.replace(/_/g, " ")} />
                {lead.companyDomain ? (
                  <Field label="Domain" value={lead.companyDomain} />
                ) : null}
                {lead.city || lead.country ? (
                  <Field
                    label="Location"
                    value={[lead.city, lead.country].filter(Boolean).join(", ")}
                  />
                ) : null}
              </dl>
            </section>

            <Separator />

            <section aria-labelledby="notes" className="flex flex-col gap-2 p-4">
              <h3
                id="notes"
                className="text-xs font-medium tracking-tight text-muted-foreground"
              >
                Notes
              </h3>
              <NotesField
                key={lead.id}
                value={lead.notes ?? ""}
                onCommit={(notes) => apply({ notes: notes || null })}
              />
            </section>

            <Separator />

            <section aria-labelledby="timeline" className="flex flex-col gap-3 p-4">
              <h3
                id="timeline"
                className="text-xs font-medium tracking-tight text-muted-foreground"
              >
                Everything that has happened
              </h3>
              <Timeline entries={payload.timeline} />
            </section>
          </div>
        </>
      )}
    </DialogContent>
  );
}

function Field({ label, value }: { label: string; value: string }): React.JSX.Element {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="truncate font-mono">{value}</dd>
    </>
  );
}

/** Saves on blur rather than on every keystroke — a note is finished, not streamed. */
function NotesField({
  value,
  onCommit,
}: {
  value: string;
  onCommit: (value: string) => void;
}): React.JSX.Element {
  const [draft, setDraft] = useState(value);

  return (
    <Textarea
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        if (draft !== value) onCommit(draft);
      }}
      placeholder="What you know about this prospect that the data does not say."
      aria-label="Notes"
      className="min-h-20 text-sm"
    />
  );
}

function CopyableEmail({ email }: { email: string }): React.JSX.Element {
  const [copied, setCopied] = useState(false);

  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard.writeText(email).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
      className="inline-flex items-center gap-1.5 font-mono text-xs text-muted-foreground hover:text-foreground"
    >
      {email}
      {copied ? (
        <CheckIcon aria-hidden="true" className="size-3 text-positive" />
      ) : (
        <CopyIcon aria-hidden="true" className="size-3" />
      )}
      <span className="sr-only">{copied ? "Copied" : "Copy email address"}</span>
    </button>
  );
}
