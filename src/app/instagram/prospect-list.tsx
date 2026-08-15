"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";

import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import {
  draftDmAction,
  markSentAction,
  setNotesAction,
  setStatusAction,
} from "@/server/instagram/actions";
import {
  INSTAGRAM_STATUSES,
  type InstagramStatus,
} from "@/server/instagram/repository";

/**
 * The prospect working surface.
 *
 * One card per account, and the card is the whole workflow: read the bio, write
 * the message, copy it, open the thread, record what happened. The Lead
 * Generator's Send page is the reference — the operator works top to bottom and
 * never has to hold anything in their head between two screens.
 *
 * The one place this differs from its WhatsApp ancestor is the copy step, and
 * it differs because it has to. `wa.me` takes a `?text=` parameter and opens
 * with the message in the box; Instagram has no equivalent on any of its URL
 * schemes, so the message goes to the clipboard and the operator pastes it.
 * That is one extra keystroke per prospect and there is no way around it.
 */

export interface ProspectView {
  id: string;
  handle: string;
  displayName: string | null;
  bio: string | null;
  followers: number | null;
  websiteUrl: string | null;
  category: string | null;
  place: string | null;
  sourceQuery: string;
  status: InstagramStatus;
  draftBody: string | null;
  sentBody: string | null;
  sentAt: string | null;
  notes: string | null;
  links: { dm: string; profile: string };
}

const STATUS_LABELS: Record<InstagramStatus, string> = {
  new: "New",
  sent: "Sent",
  skipped: "Skipped",
  replied: "Replied",
  won: "Client",
  dnc: "Do not contact",
};

const STATUS_VARIANTS: Record<
  InstagramStatus,
  "default" | "secondary" | "outline" | "destructive"
> = {
  new: "outline",
  sent: "secondary",
  skipped: "ghost" as "outline",
  replied: "default",
  won: "default",
  dnc: "destructive",
};

function formatFollowers(count: number | null): string {
  if (count === null) return "—";
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K`;
  return String(count);
}

export function ProspectList({
  prospects,
  counts,
  total,
  page,
  pageSize,
  status,
  search,
  minFollowers,
}: {
  prospects: ProspectView[];
  counts: Record<InstagramStatus, number>;
  total: number;
  page: number;
  pageSize: number;
  status: InstagramStatus | "all";
  search: string;
  minFollowers: number;
}): React.JSX.Element {
  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  /** A URL with one filter changed and the page reset. */
  function href(overrides: Record<string, string | number | undefined>): string {
    const params = new URLSearchParams();
    const merged = {
      status: status === "all" ? undefined : status,
      q: search || undefined,
      min: minFollowers > 0 ? String(minFollowers) : undefined,
      ...overrides,
    };
    for (const [key, value] of Object.entries(merged)) {
      if (value !== undefined && value !== "") params.set(key, String(value));
    }
    const query = params.toString();
    return query ? `/instagram?${query}` : "/instagram";
  }

  return (
    <div className="flex flex-col gap-4">
      <section aria-label="Filters" className="flex flex-col gap-3">
        <nav aria-label="Status" className="flex flex-wrap items-center gap-1">
          <FilterChip href={href({ status: undefined, page: undefined })} active={status === "all"}>
            All {total > 0 ? `(${Object.values(counts).reduce((a, b) => a + b, 0)})` : ""}
          </FilterChip>
          {INSTAGRAM_STATUSES.map((value) => (
            <FilterChip
              key={value}
              href={href({ status: value, page: undefined })}
              active={status === value}
            >
              {STATUS_LABELS[value]} ({counts[value]})
            </FilterChip>
          ))}
        </nav>

        <form action="/instagram" method="get" className="flex flex-wrap items-center gap-2">
          {status !== "all" ? <input type="hidden" name="status" value={status} /> : null}
          <Input
            type="search"
            name="q"
            defaultValue={search}
            placeholder="Search handle, name or bio"
            aria-label="Search prospects"
            className="h-8 w-full max-w-64 text-xs"
          />
          <Input
            type="number"
            name="min"
            min={0}
            step={100}
            defaultValue={minFollowers > 0 ? minFollowers : ""}
            placeholder="Min followers"
            aria-label="Minimum follower count"
            className="h-8 w-36 text-xs"
          />
          <Button type="submit" size="sm" variant="outline">
            Filter
          </Button>
          {search || minFollowers > 0 ? (
            <Link
              href={href({ q: undefined, min: undefined, page: undefined })}
              className="text-xs text-muted-foreground underline-offset-4 hover:underline"
            >
              Clear
            </Link>
          ) : null}
        </form>
      </section>

      {prospects.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border px-6 py-12 text-center text-sm text-muted-foreground">
          Nothing matches that filter.
        </p>
      ) : (
        <ul className="flex flex-col gap-3">
          {prospects.map((prospect) => (
            <li key={prospect.id}>
              <ProspectCard prospect={prospect} />
            </li>
          ))}
        </ul>
      )}

      {totalPages > 1 ? (
        <nav
          aria-label="Pagination"
          className="flex items-center justify-between gap-2 text-xs"
        >
          <span className="text-muted-foreground tabular-nums">
            Page {page} of {totalPages} · {total.toLocaleString()} prospects
          </span>
          <span className="flex gap-2">
            {page > 1 ? (
              <Link
                href={href({ page: page - 1 })}
                className={cn(buttonVariants({ variant: "outline", size: "sm" }))}
              >
                Previous
              </Link>
            ) : null}
            {page < totalPages ? (
              <Link
                href={href({ page: page + 1 })}
                className={cn(buttonVariants({ variant: "outline", size: "sm" }))}
              >
                Next
              </Link>
            ) : null}
          </span>
        </nav>
      ) : null}
    </div>
  );
}

function FilterChip({
  href,
  active,
  children,
}: {
  href: string;
  active: boolean;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      className={cn(
        "rounded-md px-2 py-1 text-xs whitespace-nowrap transition-colors",
        active
          ? "bg-secondary text-secondary-foreground"
          : "text-muted-foreground hover:bg-muted hover:text-foreground",
      )}
    >
      {children}
    </Link>
  );
}

/* -------------------------------------------------------------------------
 * One prospect
 * ---------------------------------------------------------------------- */

function ProspectCard({ prospect }: { prospect: ProspectView }): React.JSX.Element {
  const router = useRouter();
  const bodyId = useId();
  const notesId = useId();

  // Seeded from the stored draft, then owned by the textarea. What gets
  // recorded on "Mark sent" is this value, not `prospect.draftBody` — the
  // operator's edit is the message that was actually sent.
  const [body, setBody] = useState(prospect.draftBody ?? "");
  const [notes, setNotes] = useState(prospect.notes ?? "");
  const [showNotes, setShowNotes] = useState(false);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const finished = prospect.status === "won" || prospect.status === "dnc";
  const canMessage = body.trim().length > 0 && !finished;

  function run(action: () => Promise<{ ok: true } | { ok: false; error: string }>): void {
    setStatus(null);
    setError(null);
    startTransition(async () => {
      const result = await action();
      if (!result.ok) {
        setError(result.error);
        return;
      }
      router.refresh();
    });
  }

  function draft(): void {
    setStatus(null);
    setError(null);
    setWarnings([]);
    startTransition(async () => {
      const result = await draftDmAction(prospect.id);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setBody(result.body);
      setWarnings(result.warnings);
      setStatus("Draft written. Read it before you send it.");
      router.refresh();
    });
  }

  /**
   * Fired from the anchor's `onClick`, deliberately without `await` in the
   * handler.
   *
   * The anchor's own navigation opens the DM thread natively, so it is never
   * caught by a popup blocker. Awaiting the clipboard promise before opening
   * the tab — the obvious way to write this — would spend the user-activation
   * token on the await and let the browser refuse the new window.
   */
  function copyToClipboard(): void {
    setError(null);
    navigator.clipboard.writeText(body).then(
      () => setStatus("Copied — paste it into the DM box."),
      () =>
        setError(
          "Could not reach the clipboard. Select the message above and copy it by hand.",
        ),
    );
  }

  return (
    <article className="flex flex-col gap-3 rounded-lg border border-border p-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <a
              href={prospect.links.profile}
              target="_blank"
              rel="noopener noreferrer"
              className="font-mono text-sm font-medium text-primary underline-offset-4 hover:underline"
            >
              @{prospect.handle}
            </a>
            <Badge variant={STATUS_VARIANTS[prospect.status]}>
              {STATUS_LABELS[prospect.status]}
            </Badge>
          </div>
          {prospect.displayName ? (
            <p className="text-sm">{prospect.displayName}</p>
          ) : null}
          <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span className="tabular-nums">
              {formatFollowers(prospect.followers)} followers
            </span>
            {prospect.category ? <span>{prospect.category}</span> : null}
            {prospect.place ? <span>{prospect.place}</span> : null}
            {prospect.websiteUrl ? (
              <a
                href={prospect.websiteUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="underline-offset-4 hover:underline"
              >
                {prospect.websiteUrl.replace(/^https?:\/\//, "")}
              </a>
            ) : null}
          </p>
        </div>
      </header>

      {prospect.bio ? (
        <p className="rounded-md bg-muted/50 px-3 py-2 text-xs leading-relaxed">
          {prospect.bio}
        </p>
      ) : (
        <p className="text-xs text-muted-foreground">
          No bio was captured. Open the profile, then add anything useful to notes below —
          the draft reads them.
        </p>
      )}

      {prospect.status === "sent" && prospect.sentBody ? (
        <div className="flex flex-col gap-1">
          <p className="text-xs text-muted-foreground">
            Sent{" "}
            {prospect.sentAt
              ? new Date(prospect.sentAt).toLocaleString(undefined, {
                  dateStyle: "medium",
                  timeStyle: "short",
                })
              : ""}
          </p>
          <pre className="max-h-40 overflow-auto rounded-md bg-muted px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap">
            {prospect.sentBody}
          </pre>
        </div>
      ) : null}

      {!finished && (body.length > 0 || prospect.status === "new") ? (
        <div className="flex flex-col gap-2">
          <label htmlFor={bodyId} className="text-xs text-muted-foreground">
            The message
          </label>
          <Textarea
            id={bodyId}
            value={body}
            onChange={(event) => setBody(event.target.value)}
            rows={4}
            placeholder="Write the DM, or press “Write the DM” to have it drafted."
            className="font-mono text-xs leading-relaxed"
          />
          <p className="text-xs text-muted-foreground tabular-nums">
            {body.trim().length} characters · Instagram&rsquo;s limit is 1000
          </p>
        </div>
      ) : null}

      {warnings.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {warnings.map((warning) => (
            <li
              key={warning}
              className="rounded-md border border-border bg-muted/50 px-3 py-2 text-xs"
            >
              <span aria-hidden="true">▲</span> {warning}
            </li>
          ))}
        </ul>
      ) : null}

      {showNotes ? (
        <div className="flex flex-col gap-2">
          <label htmlFor={notesId} className="text-xs text-muted-foreground">
            Notes — the draft reads these
          </label>
          <Textarea
            id={notesId}
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
            rows={3}
            placeholder="Paste the full bio, or anything you noticed on their profile."
            className="text-xs"
          />
          <div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() =>
                run(async () => {
                  const result = await setNotesAction({
                    prospectId: prospect.id,
                    notes: notes.trim() === "" ? null : notes,
                  });
                  if (result.ok) setStatus("Notes saved.");
                  return result;
                })
              }
            >
              Save notes
            </Button>
          </div>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        {!finished ? (
          <Button type="button" size="sm" disabled={pending} onClick={draft}>
            {body.length > 0 ? "Rewrite the DM" : "Write the DM"}
          </Button>
        ) : null}

        {canMessage ? (
          <a
            href={prospect.links.dm}
            target="_blank"
            rel="noopener noreferrer"
            onClick={copyToClipboard}
            className={cn(buttonVariants({ variant: "outline", size: "sm" }))}
          >
            Copy &amp; open DM ↗
          </a>
        ) : null}

        {canMessage ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={pending}
            onClick={() => run(() => markSentAction({ prospectId: prospect.id, body }))}
          >
            Mark as sent
          </Button>
        ) : null}

        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => setShowNotes((open) => !open)}
          aria-expanded={showNotes}
        >
          {showNotes ? "Hide notes" : "Notes"}
        </Button>

        <StatusMenu prospect={prospect} pending={pending} onPick={(next) =>
          run(() => setStatusAction({ prospectId: prospect.id, status: next }))
        } />
      </div>

      {status ? (
        <p role="status" className="text-xs text-muted-foreground">
          {status}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      <p className="text-[0.65rem] text-muted-foreground">
        <span className="font-mono">found via</span> {prospect.sourceQuery}
      </p>
    </article>
  );
}

/**
 * The status transitions, as plain buttons.
 *
 * Not a dropdown: there are five of them, the operator uses two of them all day
 * ("skipped" and "replied"), and a menu would put both behind a click. The two
 * destructive ones are visually separated rather than hidden — `dnc` in
 * particular is the one status this system will not let you undo by accident,
 * and it should look like it.
 */
function StatusMenu({
  prospect,
  pending,
  onPick,
}: {
  prospect: ProspectView;
  pending: boolean;
  onPick: (status: InstagramStatus) => void;
}): React.JSX.Element {
  const [confirmDnc, setConfirmDnc] = useState(false);

  const offered = INSTAGRAM_STATUSES.filter(
    (value) => value !== prospect.status && value !== "sent" && value !== "dnc",
  );

  return (
    <span className="flex flex-wrap items-center gap-2">
      {offered.map((value) => (
        <Button
          key={value}
          type="button"
          size="sm"
          variant="ghost"
          disabled={pending}
          onClick={() => onPick(value)}
        >
          {STATUS_LABELS[value]}
        </Button>
      ))}

      {prospect.status !== "dnc" ? (
        <Button
          type="button"
          size="sm"
          variant={confirmDnc ? "destructive" : "ghost"}
          disabled={pending}
          onClick={() => {
            if (!confirmDnc) {
              setConfirmDnc(true);
              return;
            }
            onPick("dnc");
          }}
        >
          {confirmDnc ? "Confirm — never contact" : "Do not contact"}
        </Button>
      ) : null}
    </span>
  );
}
