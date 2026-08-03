"use client";

import { BookmarkIcon, MoreHorizontalIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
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
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { deleteViewAction, saveViewAction } from "@/server/leads/grid-actions";
import { hasActiveFilters, sameLeadQuery, type LeadQuery } from "@/server/leads/filters";
import type { SavedView } from "@/server/leads/views";

import { cn } from "@/lib/utils";

/**
 * The saved views bar — `PLAN.md` §8 Phase 3.
 *
 * Views are ordinary links to a filtered URL, not buttons that set state. That
 * means middle-click opens one in a tab, the browser's back button works
 * through them, and a view can be copied out of the address bar and sent to
 * someone — all of which fall out of the URL being the source of truth.
 */
export function ViewsBar({
  views,
  query,
}: {
  views: SavedView[];
  query: LeadQuery;
}): React.JSX.Element {
  const router = useRouter();
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const active = views.find((view) => sameLeadQuery(view.query, query));
  const unsaved = hasActiveFilters(query) && !active;

  const save = (): void => {
    setError(null);
    startTransition(async () => {
      const result = await saveViewAction(name, query);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      if (!result.data.ok) {
        setError(result.data.error);
        return;
      }
      setSaving(false);
      setName("");
      router.refresh();
    });
  };

  const remove = (id: string): void => {
    startTransition(async () => {
      await deleteViewAction(id);
      router.refresh();
    });
  };

  return (
    <div className="flex flex-wrap items-center gap-1">
      <ViewLink href="/leads" active={!active && !hasActiveFilters(query)}>
        All leads
      </ViewLink>

      {views.map((view) => (
        <span key={view.id} className="group/view relative inline-flex items-center">
          <ViewLink href={view.href} active={active?.id === view.id}>
            {view.name}
          </ViewLink>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  // Always in the DOM and always reachable by keyboard; only its
                  // *appearance* is tied to hover. Revealing it with `hidden`
                  // would put the only way to delete a view behind a pointer.
                  className="opacity-0 transition-opacity group-hover/view:opacity-100 focus-visible:opacity-100"
                  aria-label={`Actions for the ${view.name} view`}
                />
              }
            >
              <MoreHorizontalIcon aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem
                onClick={() => {
                  setName(view.name);
                  setSaving(true);
                }}
              >
                Update to the current filter
              </DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onClick={() => remove(view.id)}>
                Delete view
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
      ))}

      {unsaved ? (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setSaving(true)}
          className="text-muted-foreground"
        >
          <BookmarkIcon aria-hidden="true" />
          Save this filter
        </Button>
      ) : null}

      <Dialog open={saving} onOpenChange={setSaving}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Save this view</DialogTitle>
            <DialogDescription>
              The filters and the sort order are saved. The page you are on is not — a
              view should mean the same thing every time it is opened.
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="view-name">Name</Label>
            <Input
              id="view-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && name.trim()) save();
              }}
              placeholder="Replied, not yet booked"
              autoFocus
              aria-describedby={error ? "view-name-error" : undefined}
              aria-invalid={error ? true : undefined}
            />
            {error ? (
              <p id="view-name-error" role="alert" className="text-xs text-destructive">
                {error}
              </p>
            ) : null}
            <p className="text-xs text-muted-foreground">
              Saving over a name you already use replaces that view.
            </p>
          </div>

          <DialogFooter>
            <Button variant="ghost" onClick={() => setSaving(false)}>
              Cancel
            </Button>
            <Button onClick={save} disabled={!name.trim() || pending}>
              {pending ? "Saving…" : "Save view"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function ViewLink({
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
      scroll={false}
      aria-current={active ? "page" : undefined}
      className={cn(
        "rounded-md px-2 py-1 text-xs transition-colors",
        active
          ? "bg-secondary font-medium text-secondary-foreground"
          : "text-muted-foreground hover:bg-muted hover:text-foreground",
      )}
    >
      {children}
    </Link>
  );
}
