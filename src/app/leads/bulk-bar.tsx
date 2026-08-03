"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuNote,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Label } from "@/components/ui/label";
import {
  addTagsAction,
  deleteLeadsAction,
  enrolAction,
  removeTagsAction,
  setStageAction,
  suppressAction,
  type Selection,
} from "@/server/leads/grid-actions";
import { generateDraftsAction } from "@/server/ai/actions";
import type { LeadFacets, GridContext } from "@/server/leads/query";
import { toSavedViewQuery, type LeadQuery, type LeadStage } from "@/server/leads/filters";

import { stageLabel } from "./chips";

/**
 * The bar that appears when rows are selected — §8 Phase 3's "bulk actions
 * (tag, stage, enrol, suppress, delete)".
 *
 * §7: "Every destructive action confirms." Suppress and delete open a dialog
 * that names the number and spells out what cannot be undone. Tag, untag,
 * stage and enrol do not, because all four are reversible in one more click and
 * a confirm on a reversible action just trains the operator to dismiss dialogs
 * without reading them.
 */

/** Only the stages an operator may set by hand — see `bulkSetStage`. */
const SETTABLE_STAGES: LeadStage[] = [
  "new",
  "researching",
  "ready",
  "contacted",
  "replied",
  "positive",
  "meeting_scheduled",
  "won",
  "lost",
];

export function BulkBar({
  selectedIds,
  allMatching,
  matchCount,
  query,
  facets,
  context,
  onDone,
  enrolOpen,
  onEnrolOpenChange,
}: {
  selectedIds: string[];
  /** True when the operator chose "select all N matching", not just the page. */
  allMatching: boolean;
  matchCount: number;
  query: LeadQuery;
  facets: LeadFacets;
  context: GridContext;
  onDone: () => void;
  /** Controlled by the grid so `e` can open the campaign list from a row. */
  enrolOpen: boolean;
  onEnrolOpenChange: (open: boolean) => void;
}): React.JSX.Element | null {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [result, setResult] = useState<{ tone: "ok" | "bad"; message: string } | null>(
    null,
  );
  const [confirming, setConfirming] = useState<"suppress" | "delete" | null>(null);
  const [alsoSuppress, setAlsoSuppress] = useState(false);

  const count = allMatching ? matchCount : selectedIds.length;
  if (count === 0) return null;

  /**
   * What the server is told to act on.
   *
   * "All matching" ships the filter, not ten thousand ids — and the server
   * re-parses and re-runs it inside the workspace scope rather than trusting
   * any list the browser assembled.
   */
  const selection: Selection = allMatching
    ? { mode: "matching", query: toSavedViewQuery(query) }
    : { mode: "ids", ids: selectedIds };

  const run = (
    action: () => Promise<{ ok: boolean; data?: { message: string }; error?: string }>,
  ): void => {
    setResult(null);
    startTransition(async () => {
      const outcome = await action();
      if (outcome.ok && outcome.data) {
        setResult({ tone: "ok", message: outcome.data.message });
        onDone();
        router.refresh();
      } else {
        setResult({ tone: "bad", message: outcome.error ?? "That did not work." });
      }
      setConfirming(null);
    });
  };

  const noun = count === 1 ? "lead" : "leads";

  return (
    <>
      <div
        role="region"
        aria-label="Actions for the selected leads"
        className="sticky top-0 z-20 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-surface-2 px-3 py-2"
      >
        <span aria-live="polite" className="text-xs font-medium">
          <span className="font-mono tabular-nums">{count.toLocaleString()}</span> {noun}{" "}
          selected
        </span>

        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button variant="outline" size="sm" disabled={pending}>
                Tag
              </Button>
            }
          />
          <DropdownMenuContent align="start" className="max-h-80 w-56 overflow-y-auto">
            <DropdownMenuGroup>
              <DropdownMenuLabel>Add a tag</DropdownMenuLabel>
              {facets.tags.length === 0 ? (
                <DropdownMenuItem disabled>No tags yet</DropdownMenuItem>
              ) : (
                facets.tags.map((tag) => (
                  <DropdownMenuItem
                    key={tag.id}
                    onClick={() => run(() => addTagsAction(selection, [tag.id]))}
                  >
                    <span
                      aria-hidden="true"
                      className="size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: tag.color }}
                    />
                    {tag.name}
                  </DropdownMenuItem>
                ))
              )}
            </DropdownMenuGroup>
            {facets.tags.length > 0 ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuGroup>
                  <DropdownMenuLabel>Remove a tag</DropdownMenuLabel>
                  {facets.tags.map((tag) => (
                    <DropdownMenuItem
                      key={`remove-${tag.id}`}
                      onClick={() => run(() => removeTagsAction(selection, [tag.id]))}
                    >
                      Remove {tag.name}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuGroup>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>

        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button variant="outline" size="sm" disabled={pending}>
                Stage
              </Button>
            }
          />
          <DropdownMenuContent align="start">
            <DropdownMenuGroup>
              {SETTABLE_STAGES.map((stage) => (
                <DropdownMenuItem
                  key={stage}
                  onClick={() => run(() => setStageAction(selection, stage))}
                >
                  {stageLabel(stage)}
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuNote className="max-w-56">
              Unsubscribed and bounced are recorded by the system when they happen, so
              they are not offered here.
            </DropdownMenuNote>
          </DropdownMenuContent>
        </DropdownMenu>

        <DropdownMenu open={enrolOpen} onOpenChange={onEnrolOpenChange}>
          <DropdownMenuTrigger
            render={
              <Button variant="outline" size="sm" disabled={pending}>
                Enrol
              </Button>
            }
          />
          <DropdownMenuContent align="start" className="w-64">
            {context.campaigns.length === 0 ? (
              <>
                <DropdownMenuNote className="max-w-64">
                  No campaigns yet. A campaign holds the sequence of steps these leads
                  would receive.
                </DropdownMenuNote>
                <DropdownMenuGroup>
                  <DropdownMenuItem onClick={() => router.push("/campaigns/new")}>
                    Create a campaign
                  </DropdownMenuItem>
                </DropdownMenuGroup>
              </>
            ) : (
              <>
                <DropdownMenuGroup>
                  {context.campaigns.map((campaign) => (
                    <DropdownMenuItem
                      key={campaign.id}
                      onClick={() => run(() => enrolAction(selection, campaign.id))}
                    >
                      <span className="flex-1 truncate">{campaign.name}</span>
                      {/*
                        The status is here because enrolling into a draft or
                        paused campaign is allowed and silent: the leads join
                        and simply wait. Without the word next to the name, an
                        operator would enrol two hundred leads into a paused
                        campaign and wonder why nothing sent.
                      */}
                      <span className="font-mono text-[10px] text-muted-foreground">
                        {campaign.status}
                      </span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuGroup>
                <DropdownMenuSeparator />
                <DropdownMenuNote className="max-w-64">
                  Only an active campaign sends. Leads enrolled into a draft or paused one
                  wait where they are until it is activated.
                </DropdownMenuNote>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>

        {/*
          Phase 4. Only for an explicit id selection: "all matching" could be
          ten thousand leads, and each one is a real model call against a
          rate-limited free tier. The operator selects who they mean.
        */}
        <Button
          variant="outline"
          size="sm"
          disabled={pending || allMatching || selectedIds.length > 200}
          title={
            allMatching
              ? "Select specific leads to draft — “all matching” could be thousands of model calls."
              : selectedIds.length > 200
                ? "Draft at most 200 at a time."
                : undefined
          }
          onClick={() =>
            run(async () => {
              const outcome = await generateDraftsAction({ leadIds: selectedIds });
              if (!outcome.ok) return outcome;
              const { generated, blocked, failed } = outcome.summary;
              return {
                ok: true,
                data: {
                  message: [
                    `${generated} drafted`,
                    blocked > 0 ? `${blocked} need context first` : null,
                    failed > 0 ? `${failed} failed` : null,
                  ]
                    .filter(Boolean)
                    .join(", "),
                },
              };
            })
          }
        >
          Draft
        </Button>

        <div className="ml-auto flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={pending}
            onClick={() => setConfirming("suppress")}
          >
            Suppress
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={pending}
            className="text-destructive"
            onClick={() => {
              setAlsoSuppress(false);
              setConfirming("delete");
            }}
          >
            Delete
          </Button>
          <Button variant="ghost" size="sm" onClick={onDone}>
            Clear
          </Button>
        </div>
      </div>

      {result ? (
        <Alert variant={result.tone === "ok" ? "default" : "destructive"}>
          <AlertTitle>{result.tone === "ok" ? "Done" : "That did not work"}</AlertTitle>
          <AlertDescription>{result.message}</AlertDescription>
        </Alert>
      ) : null}

      <Dialog
        open={confirming === "suppress"}
        onOpenChange={(open) => !open && setConfirming(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Suppress {count.toLocaleString()} {noun}?
            </DialogTitle>
            <DialogDescription>
              Their addresses go on the suppression list and are marked do-not-contact.
              Nothing will be sent to them again, and re-importing them will not bring
              them back. The lead records themselves stay where they are.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirming(null)}>
              Cancel
            </Button>
            <Button
              disabled={pending}
              onClick={() => run(() => suppressAction(selection))}
            >
              {pending ? "Suppressing…" : `Suppress ${count.toLocaleString()}`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={confirming === "delete"}
        onOpenChange={(open) => !open && setConfirming(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Delete {count.toLocaleString()} {noun}?
            </DialogTitle>
            <DialogDescription>
              This also deletes their messages, replies, activity and any AI generations.
              It cannot be undone.
            </DialogDescription>
          </DialogHeader>

          <label className="flex items-start gap-2.5 rounded-lg border border-border p-3 text-sm">
            <Checkbox
              checked={alsoSuppress}
              onCheckedChange={(checked) => setAlsoSuppress(checked === true)}
              className="mt-0.5"
            />
            <span className="flex flex-col gap-1">
              <span className="font-medium">
                Also add their addresses to the suppression list
              </span>
              <span className="text-xs text-muted-foreground">
                Leave this off for a bad import you want to redo — it makes the addresses
                permanently un-importable. Turn it on for an erasure request, where the
                point is that they never come back.
              </span>
            </span>
          </label>

          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirming(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={pending}
              onClick={() => run(() => deleteLeadsAction(selection, alsoSuppress))}
            >
              {pending ? "Deleting…" : `Delete ${count.toLocaleString()}`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** Re-exported for the grid's own "select all matching" affordance. */
export { Label };
