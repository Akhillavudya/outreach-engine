"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useTransition } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  RANGE_LABELS,
  RANGE_PRESETS,
  analyticsSearchParams,
  type AnalyticsWindow,
  type ResolvedRange,
} from "@/server/analytics/window";

/**
 * §7: "Every metric is filterable by campaign, date range, and segment."
 *
 * The URL is the only place the window lives, exactly as on the lead grid —
 * there is no `useState` mirror, because a second copy is a chance for the
 * chart and the address bar to describe different things, and this page's links
 * (drill-through, CSV export) are all built from the URL.
 */
export function AnalyticsFilters({
  window,
  range,
  campaigns,
  tags,
  exportHref,
}: {
  window: AnalyticsWindow;
  range: ResolvedRange;
  campaigns: { id: string; name: string; status: string }[];
  tags: { id: string; name: string; color: string }[];
  exportHref: string;
}): React.JSX.Element {
  const router = useRouter();
  const pathname = usePathname();
  const [pending, startTransition] = useTransition();

  const set = useCallback(
    (patch: Partial<AnalyticsWindow>) => {
      const next = { ...window, ...patch };
      const search = analyticsSearchParams(next).toString();
      startTransition(() => {
        router.push(search ? `${pathname}?${search}` : pathname, { scroll: false });
      });
    },
    [pathname, router, window],
  );

  const campaign = campaigns.find((row) => row.id === window.campaign);

  return (
    <div
      className="flex flex-wrap items-center gap-2"
      data-pending={pending ? "" : undefined}
    >
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button variant="outline" size="sm">
              {RANGE_LABELS[window.range]}
            </Button>
          }
        />
        <DropdownMenuContent align="start">
          {RANGE_PRESETS.filter((preset) => preset !== "custom").map((preset) => (
            <DropdownMenuItem key={preset} onClick={() => set({ range: preset })}>
              {RANGE_LABELS[preset]}
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => set({ range: "custom" })}>
            Custom dates…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {window.range === "custom" ? (
        <div className="flex items-center gap-1">
          <Label htmlFor="analytics-from" className="sr-only">
            From
          </Label>
          <Input
            id="analytics-from"
            type="date"
            value={window.from ?? ""}
            className="h-8 w-36 font-mono text-xs"
            onChange={(event) => set({ from: event.target.value || null })}
          />
          <span aria-hidden="true" className="text-xs text-muted-foreground">
            to
          </span>
          <Label htmlFor="analytics-to" className="sr-only">
            To
          </Label>
          <Input
            id="analytics-to"
            type="date"
            value={window.to ?? ""}
            className="h-8 w-36 font-mono text-xs"
            onChange={(event) => set({ to: event.target.value || null })}
          />
        </div>
      ) : null}

      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button variant="outline" size="sm">
              {campaign ? campaign.name : "All campaigns"}
            </Button>
          }
        />
        <DropdownMenuContent align="start" className="max-h-80 w-56 overflow-y-auto">
          <DropdownMenuItem onClick={() => set({ campaign: null })}>
            All campaigns
          </DropdownMenuItem>
          {campaigns.length > 0 ? <DropdownMenuSeparator /> : null}
          {campaigns.map((row) => (
            <DropdownMenuItem key={row.id} onClick={() => set({ campaign: row.id })}>
              <span className="flex-1 truncate">{row.name}</span>
              {row.status !== "active" ? (
                <span className="ml-2 text-xs text-muted-foreground">{row.status}</span>
              ) : null}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>

      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button variant="outline" size="sm">
              Segment
              {window.tag.length > 0 ? (
                <Badge variant="secondary">{window.tag.length}</Badge>
              ) : null}
            </Button>
          }
        />
        <DropdownMenuContent align="start" className="max-h-80 w-56 overflow-y-auto">
          {tags.length === 0 ? (
            <DropdownMenuItem disabled>No tags yet</DropdownMenuItem>
          ) : (
            tags.map((tag) => (
              <DropdownMenuCheckboxItem
                key={tag.id}
                checked={window.tag.includes(tag.id)}
                onCheckedChange={() =>
                  set({
                    tag: window.tag.includes(tag.id)
                      ? window.tag.filter((id) => id !== tag.id)
                      : [...window.tag, tag.id],
                  })
                }
              >
                <span className="flex flex-1 items-center gap-2 truncate">
                  <span
                    aria-hidden="true"
                    className="size-2 shrink-0 rounded-full"
                    style={{ backgroundColor: tag.color }}
                  />
                  <span className="truncate">{tag.name}</span>
                </span>
              </DropdownMenuCheckboxItem>
            ))
          )}
          {window.tag.length > 0 ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => set({ tag: [] })}>
                Clear segment
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>

      <p className="font-mono text-xs text-muted-foreground tabular-nums">
        {range.since ?? "beginning"} → {range.until ?? "now"}
      </p>

      {/* A plain link, not a button: it is a file download, so it needs a
          response with Content-Disposition and a Server Action cannot set one
          (`DECISIONS.md` D12). */}
      <Button
        variant="outline"
        size="sm"
        className="ml-auto"
        nativeButton={false}
        render={<Link href={exportHref} prefetch={false} />}
      >
        Export CSV
      </Button>
    </div>
  );
}
