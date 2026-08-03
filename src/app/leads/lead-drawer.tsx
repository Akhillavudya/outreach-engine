"use client";

import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import Link from "next/link";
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
import { enrolLeadAction, enrollmentAction } from "@/server/campaigns/actions";
import type { LeadEnrollment } from "@/server/db/queries/campaigns";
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
  campaigns,
  onClose,
  onNavigate,
}: {
  leadId: string | null;
  facets: LeadFacets;
  owners: { id: string; name: string | null; email: string }[];
  campaigns: { id: string; name: string; status: string }[];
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
          campaigns={campaigns}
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
  campaigns,
  onClose,
  onNavigate,
}: {
  leadId: string;
  facets: LeadFacets;
  owners: { id: string; name: string | null; email: string }[];
  campaigns: { id: string; name: string; status: string }[];
  onClose: () => void;
  onNavigate: (direction: -1 | 1) => void;
}): React.JSX.Element {
  const router = useRouter();
  const [payload, setPayload] = useState<LeadDetailPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [, startTransition] = useTransition();
  const [drafting, startDrafting] = useTransition();
  const [draftResult, setDraftResult] = useState<string | null>(null);
  const [sequenceMessage, setSequenceMessage] = useState<string | null>(null);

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

  /** Re-reads the drawer after something outside `apply` changed the lead. */
  const reload = (): void => {
    startTransition(async () => {
      const refreshed = await getLeadDetailAction(leadId);
      if (refreshed.ok) setPayload(refreshed.data);
      router.refresh();
    });
  };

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

            {/* Phase 6. Enrolling is reversible in one click from the list
                below, so it does not confirm — see §7's rule about not
                training the operator to dismiss dialogs. */}
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button variant="outline" size="sm" disabled={lead.doNotContact}>
                    Enrol
                  </Button>
                }
              />
              <DropdownMenuContent align="start" className="w-64">
                {campaigns.length === 0 ? (
                  <DropdownMenuNote className="max-w-64">
                    No campaigns yet. A campaign holds the steps this lead would
                    receive.
                  </DropdownMenuNote>
                ) : (
                  campaigns.map((campaign) => (
                    <DropdownMenuItem
                      key={campaign.id}
                      onClick={() =>
                        startTransition(async () => {
                          setSequenceMessage(null);
                          const result = await enrolLeadAction({
                            leadId: lead.id,
                            campaignId: campaign.id,
                          });
                          setSequenceMessage(
                            result.ok ? result.data.message : result.error,
                          );
                          if (result.ok) reload();
                        })
                      }
                    >
                      <span className="flex-1 truncate">{campaign.name}</span>
                      <span className="font-mono text-[10px] text-muted-foreground">
                        {campaign.status}
                      </span>
                    </DropdownMenuItem>
                  ))
                )}
              </DropdownMenuContent>
            </DropdownMenu>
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

            <section aria-labelledby="sequences" className="flex flex-col gap-2 p-4">
              <h3
                id="sequences"
                className="text-xs font-medium tracking-tight text-muted-foreground"
              >
                Sequences
              </h3>
              <Sequences
                enrollments={payload.enrollments}
                onChanged={(message) => {
                  setSequenceMessage(message);
                  reload();
                }}
              />
              {sequenceMessage ? (
                <p aria-live="polite" className="text-xs text-muted-foreground">
                  {sequenceMessage}
                </p>
              ) : null}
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

/**
 * Which sequences this lead is in — Phase 6's half of the drawer.
 *
 * `nextRunAt` is the line that matters: it is the system stating, before the
 * fact, what it is about to do to this person and when. §7 asks for every
 * automated decision to be visible, and for one lead this is that promise.
 */
const ENROLLMENT_STATUS: Record<
  LeadEnrollment["status"],
  { glyph: string; label: string; className: string }
> = {
  active: { glyph: "●", label: "active", className: "text-primary" },
  paused: { glyph: "⏸", label: "paused", className: "text-amber-600 dark:text-amber-500" },
  completed: { glyph: "✓", label: "finished", className: "text-muted-foreground" },
  stopped_replied: {
    glyph: "↩",
    label: "stopped — they replied",
    className: "text-emerald-600 dark:text-emerald-500",
  },
  stopped_bounced: {
    glyph: "✕",
    label: "stopped — bounced",
    className: "text-destructive",
  },
  stopped_unsubscribed: {
    glyph: "⊘",
    label: "stopped — unsubscribed",
    className: "text-destructive",
  },
  stopped_manual: { glyph: "■", label: "stopped by you", className: "text-muted-foreground" },
};

function Sequences({
  enrollments,
  onChanged,
}: {
  enrollments: LeadEnrollment[];
  onChanged: (message: string) => void;
}): React.JSX.Element {
  const [pending, startTransition] = useTransition();
  /** Stopping cancels every pending step, so it takes a second click. */
  const [confirmStopId, setConfirmStopId] = useState<string | null>(null);

  if (enrollments.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        Not in any sequence. Use Enrol above to put this lead into a campaign.
      </p>
    );
  }

  const act = (enrollmentId: string, action: "pause" | "resume" | "stop"): void => {
    if (action === "stop" && confirmStopId !== enrollmentId) {
      setConfirmStopId(enrollmentId);
      return;
    }
    startTransition(async () => {
      const result = await enrollmentAction({ enrollmentId, action });
      setConfirmStopId(null);
      onChanged(result.ok ? result.data.message : result.error);
    });
  };

  return (
    <ul className="flex flex-col gap-2">
      {enrollments.map((enrollment) => {
        const style = ENROLLMENT_STATUS[enrollment.status];
        const live = enrollment.status === "active" || enrollment.status === "paused";

        return (
          <li
            key={enrollment.enrollmentId}
            className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-border px-3 py-2"
          >
            <Link
              href={`/campaigns/${enrollment.campaignId}`}
              className="min-w-0 flex-1 truncate text-sm underline-offset-4 hover:underline"
            >
              {enrollment.campaignName}
            </Link>

            <span className={`font-mono text-xs ${style.className}`}>
              <span aria-hidden="true">{style.glyph}</span> {style.label}
            </span>

            <span className="font-mono text-xs text-muted-foreground">
              step {enrollment.currentStep + 1}
              {enrollment.stepCount > 0 ? ` of ${enrollment.stepCount}` : ""}
            </span>

            <span className="w-full font-mono text-[11px] text-muted-foreground">
              {enrollment.status === "active" && enrollment.nextRunAt ? (
                <>
                  next{" "}
                  <time
                    dateTime={enrollment.nextRunAt.toISOString()}
                    title={enrollment.nextRunAt.toISOString()}
                  >
                    {relativeTime(enrollment.nextRunAt)}
                  </time>
                </>
              ) : enrollment.status === "paused" ? (
                "paused — nothing is scheduled"
              ) : (
                `enrolled ${new Date(enrollment.enrolledAt).toLocaleDateString()}`
              )}
            </span>

            {live ? (
              <span className="flex gap-1">
                {enrollment.status === "active" ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={pending}
                    onClick={() => act(enrollment.enrollmentId, "pause")}
                  >
                    Pause
                  </Button>
                ) : (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={pending}
                    onClick={() => act(enrollment.enrollmentId, "resume")}
                  >
                    Resume
                  </Button>
                )}
                <Button
                  variant={
                    confirmStopId === enrollment.enrollmentId ? "destructive" : "ghost"
                  }
                  size="sm"
                  disabled={pending}
                  onClick={() => act(enrollment.enrollmentId, "stop")}
                >
                  {confirmStopId === enrollment.enrollmentId ? "Confirm stop" : "Stop"}
                </Button>
              </span>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

/** "in 3 days" / "2 hours ago", with the exact instant in the title attribute. */
function relativeTime(when: Date): string {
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
