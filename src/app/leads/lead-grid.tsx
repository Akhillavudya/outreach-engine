"use client";

import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
} from "@tanstack/react-table";
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { cn } from "@/lib/utils";
import {
  PAGE_SIZES,
  hasActiveFilters,
  leadQueryToHref,
  type LeadQuery,
  type SortKey,
} from "@/server/leads/filters";
import type { GridContext, LeadFacets, LeadPage, LeadRow } from "@/server/leads/query";
import type { SavedView } from "@/server/leads/views";

import { BulkBar } from "./bulk-bar";
import { EmailStatusChip, StageChip, TagChip, TimeAgo, fullName } from "./chips";
import { FilterBar } from "./filter-bar";
import { LeadDrawer } from "./lead-drawer";
import { useLeadQuery } from "./use-lead-query";
import { ViewsBar } from "./views-bar";

/**
 * The lead database — `PLAN.md` §8 Phase 3.
 *
 * The table is a real `<table>` with real `<th scope="col">` headers, driven by
 * TanStack Table for column definitions and selection state only. Sorting,
 * filtering and pagination are all server-side, so the client-side row models
 * for those are deliberately not installed: having both would mean two answers
 * to "which rows am I showing", and the wrong one would win the moment a
 * filter matched more rows than a page holds.
 *
 * §7's density target — "50 rows without scrolling on a laptop" — is why the
 * row height comes from `--spacing-row` and there are no avatars.
 */

/**
 * §7's keyboard model, declared once so the hint under the table cannot drift
 * from what the handler actually binds.
 *
 * §7 also lists `e` to enrol. It is not here, and that is deliberate: enrolment
 * needs a campaign to enrol *into*, and campaigns are Phase 6. A shortcut
 * advertised in the hint line that silently does nothing would be worse than
 * one that arrives with the feature it belongs to.
 */
const SHORTCUTS = [
  { keys: "j k", does: "move" },
  { keys: "x", does: "select" },
  { keys: "↵", does: "open" },
  { keys: "/", does: "search" },
  { keys: "⌘K", does: "commands" },
  { keys: "esc", does: "clear" },
] as const;

export function LeadGrid({
  page,
  query,
  facets,
  views,
  context,
}: {
  page: LeadPage;
  query: LeadQuery;
  facets: LeadFacets;
  views: SavedView[];
  context: GridContext;
}): React.JSX.Element {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { set, pending, hrefFor } = useLeadQuery(query);

  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [allMatching, setAllMatching] = useState(false);
  /** Row the keyboard is on. Independent of selection: `j` moves, `x` selects. */
  const [cursor, setCursor] = useState(0);
  /** The bulk bar's campaign list, opened by the `e` shortcut as well as by click. */
  const [enrolOpen, setEnrolOpen] = useState(false);

  const searchRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLTableSectionElement>(null);

  const openLeadId = searchParams.get("lead");

  /**
   * A stable identity for the current filter.
   *
   * The `query` object is rebuilt by the server on every render, so depending
   * on it directly would reset the grid whenever anything re-rendered. The
   * serialised form only changes when the filter genuinely does.
   */
  const queryKey = leadQueryToHref(query);

  /**
   * A new filter discards the selection, the cursor and any "all matching"
   * claim.
   *
   * Keeping the selection across a filter change sounds helpful and is not: a
   * lead selected before the filter can be filtered *out* by it, leaving the
   * bar reading "1 lead selected" above a table that does not contain it — and
   * a Delete button two inches to the right. The operator cannot see what they
   * would be deleting, which is exactly the situation §7's confirm-everything
   * rule exists to avoid.
   */
  useEffect(() => {
    setSelected({});
    setCursor(0);
    setAllMatching(false);
  }, [queryKey]);

  const openLead = useCallback(
    (leadId: string | null) => {
      const params = new URLSearchParams(searchParams.toString());
      if (leadId) params.set("lead", leadId);
      else params.delete("lead");
      const search = params.toString();
      router.push(search ? `${pathname}?${search}` : pathname, { scroll: false });
    },
    [pathname, router, searchParams],
  );

  const rows = page.rows;
  const selectedIds = useMemo(
    () => Object.keys(selected).filter((id) => selected[id]),
    [selected],
  );

  /**
   * The column model.
   *
   * TanStack owns the columns and the row-selection state machine; sorting,
   * filtering and pagination are `manual*: true` because the server already
   * did them. Installing the client-side models for those would give the page
   * two answers to "which rows am I showing", and the wrong one would win the
   * moment a filter matched more rows than a page holds.
   */
  const columns = useMemo<ColumnDef<LeadRow>[]>(
    () => [
      {
        id: "name",
        header: "Name",
        cell: ({ row }) => (
          <>
            <span className="flex items-center gap-1.5">
              <span className="truncate font-medium">{fullName(row.original)}</span>
              {row.original.doNotContact ? (
                <span
                  className="font-mono text-destructive"
                  title="Do not contact"
                  aria-label="Do not contact"
                >
                  ⊘
                </span>
              ) : null}
            </span>
            {row.original.title ? (
              <span className="block truncate text-muted-foreground">
                {row.original.title}
              </span>
            ) : null}
          </>
        ),
      },
      {
        id: "company",
        header: "Company",
        cell: ({ row }) => row.original.companyName ?? "—",
      },
      {
        id: "email",
        header: "Email",
        cell: ({ row }) => (
          <span className="flex items-center gap-1.5">
            <EmailStatusChip status={row.original.emailStatus} />
            <span className="truncate font-mono text-muted-foreground">
              {row.original.email ?? "—"}
            </span>
          </span>
        ),
      },
      {
        id: "stage",
        header: "Stage",
        cell: ({ row }) => <StageChip stage={row.original.stage} />,
      },
      {
        id: "tags",
        header: "Tags",
        cell: ({ row }) => (
          <span className="flex gap-1 overflow-hidden">
            {row.original.tags.slice(0, 2).map((tag) => (
              <TagChip key={tag.id} name={tag.name} color={tag.color} />
            ))}
            {row.original.tags.length > 2 ? (
              <span className="text-muted-foreground">
                +{row.original.tags.length - 2}
              </span>
            ) : null}
          </span>
        ),
      },
      {
        id: "score",
        header: "Score",
        cell: ({ row }) => row.original.score,
      },
      {
        id: "activity",
        header: "Last activity",
        cell: ({ row }) => <TimeAgo value={row.original.lastActivityAt} />,
      },
    ],
    [],
  );

  const table = useReactTable({
    data: rows,
    columns,
    state: { rowSelection: selected },
    onRowSelectionChange: (updater) => {
      setSelected((current) =>
        typeof updater === "function" ? updater(current) : updater,
      );
      // Any manual change to the selection retracts an "all matching" claim:
      // the operator is now working from a list, not from the filter.
      setAllMatching(false);
    },
    enableRowSelection: true,
    getCoreRowModel: getCoreRowModel(),
    manualPagination: true,
    manualSorting: true,
    manualFiltering: true,
    getRowId: (row) => row.id,
  });

  /** Which of the eight columns are right-aligned numbers. */
  const NUMERIC = new Set(["score", "activity"]);
  /** Column id → sort key, for the columns the server can order by. */
  const SORTABLE: Record<string, SortKey> = {
    name: "name",
    company: "company",
    email: "email",
    stage: "stage",
    score: "score",
    activity: "activity",
  };

  const toggleRow = useCallback(
    (id: string) => {
      table.getRow(id)?.toggleSelected();
    },
    [table],
  );

  const clearSelection = useCallback(() => {
    table.resetRowSelection();
  }, [table]);

  const pageSelected = rows.length > 0 && table.getIsAllRowsSelected();
  const someSelected = table.getIsSomeRowsSelected() || pageSelected;

  /**
   * §7's keyboard model, bound at the document.
   *
   * Bound here rather than on the table so `j` works wherever the operator's
   * focus happens to be — which after clicking a filter is the filter button,
   * not a row. Every branch bails out when a text field has focus, so typing
   * "jake" into search does not walk the list.
   */
  useEffect(() => {
    const handler = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      const typing = target?.closest("input, textarea, select, [contenteditable]");

      if (event.key === "/" && !typing) {
        event.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
        return;
      }

      // Everything below is a bare letter, so a modifier means the operator is
      // using a browser shortcut and this must keep its hands off.
      if (typing || event.metaKey || event.ctrlKey || event.altKey) return;
      if (openLeadId && event.key !== "Escape") return;

      switch (event.key) {
        case "j":
        case "ArrowDown":
          event.preventDefault();
          setCursor((current) => Math.min(current + 1, rows.length - 1));
          break;
        case "k":
        case "ArrowUp":
          event.preventDefault();
          setCursor((current) => Math.max(current - 1, 0));
          break;
        case "x": {
          event.preventDefault();
          const row = rows[cursor];
          if (row) toggleRow(row.id);
          break;
        }
        /*
          `e` enrols. It does not pick a campaign for the operator — it selects
          the row under the cursor if nothing is selected yet, then opens the
          same campaign list the Enrol button opens. §7 wants the keyboard to
          reach every action, not to make irreversible choices on one keystroke.
        */
        case "e": {
          event.preventDefault();
          const row = rows[cursor];
          if (selectedIds.length === 0 && row) toggleRow(row.id);
          if (selectedIds.length > 0 || row) setEnrolOpen(true);
          break;
        }
        case "Enter": {
          const row = rows[cursor];
          if (row) {
            event.preventDefault();
            openLead(row.id);
          }
          break;
        }
        case "Escape":
          if (openLeadId) openLead(null);
          else if (selectedIds.length > 0) clearSelection();
          break;
      }
    };

    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [rows, cursor, openLeadId, openLead, toggleRow, clearSelection, selectedIds.length]);

  // Keep the cursor row on screen as `j` walks past the fold.
  useEffect(() => {
    const row = bodyRef.current?.querySelector<HTMLElement>(
      `[data-row-index="${cursor}"]`,
    );
    row?.scrollIntoView({ block: "nearest" });
  }, [cursor]);

  const totalPages = Math.max(1, Math.ceil(page.total / query.perPage));
  const firstOnPage = page.total === 0 ? 0 : (query.page - 1) * query.perPage + 1;
  const lastOnPage = Math.min(query.page * query.perPage, page.total);

  return (
    <div className="flex flex-col gap-3">
      <ViewsBar views={views} query={query} />
      <FilterBar
        query={query}
        facets={facets}
        owners={context.owners}
        searchRef={searchRef}
      />

      <BulkBar
        selectedIds={selectedIds}
        allMatching={allMatching}
        matchCount={page.total}
        query={query}
        facets={facets}
        context={context}
        onDone={clearSelection}
        enrolOpen={enrolOpen}
        onEnrolOpenChange={setEnrolOpen}
      />

      {someSelected && pageSelected && page.total > rows.length ? (
        <p className="text-xs text-muted-foreground">
          All {rows.length} on this page are selected.{" "}
          <button
            type="button"
            onClick={() => setAllMatching(true)}
            className="text-primary underline underline-offset-4"
          >
            Select all {page.total.toLocaleString()} matching this filter
          </button>
          {allMatching ? " — selected." : null}
        </p>
      ) : null}

      <div
        className={cn(
          "rounded-lg border border-border transition-opacity",
          // Dim rather than blank while the server produces the next page:
          // the operator keeps their place, and the table does not jump.
          pending && "pointer-events-none opacity-60",
        )}
      >
        <Table className="text-xs">
          <TableHeader>
            {table.getHeaderGroups().map((group) => (
              <TableRow key={group.id} className="hover:bg-transparent">
                <TableHead className="w-8 pl-3">
                  <Checkbox
                    checked={pageSelected}
                    indeterminate={table.getIsSomeRowsSelected()}
                    onCheckedChange={(checked) =>
                      table.toggleAllRowsSelected(checked === true)
                    }
                    aria-label={
                      pageSelected
                        ? "Clear the selection"
                        : "Select every lead on this page"
                    }
                  />
                </TableHead>
                {group.headers.map((header) => {
                  const sort = SORTABLE[header.column.id];
                  const numeric = NUMERIC.has(header.column.id);
                  const label = flexRender(
                    header.column.columnDef.header,
                    header.getContext(),
                  );

                  return sort ? (
                    <SortableHead
                      key={header.id}
                      sort={sort}
                      query={query}
                      hrefFor={hrefFor}
                      numeric={numeric}
                    >
                      {label}
                    </SortableHead>
                  ) : (
                    // Tags has no server-side ordering — a lead can carry
                    // several, so "sort by tag" has no single answer.
                    <TableHead
                      key={header.id}
                      scope="col"
                      className="font-normal text-muted-foreground"
                    >
                      {label}
                    </TableHead>
                  );
                })}
              </TableRow>
            ))}
          </TableHeader>

          <TableBody ref={bodyRef}>
            {rows.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell
                  colSpan={table.getAllColumns().length + 1}
                  className="h-32 p-6 text-center whitespace-normal"
                >
                  <EmptyState query={query} />
                </TableCell>
              </TableRow>
            ) : (
              table.getRowModel().rows.map((row, index) => (
                <TableRow
                  key={row.id}
                  data-row-index={index}
                  data-state={row.getIsSelected() ? "selected" : undefined}
                  onClick={(event) => {
                    // A click inside the checkbox cell is a selection, not a
                    // request to open the drawer over the thing just ticked.
                    if ((event.target as HTMLElement).closest("[data-no-open]")) return;
                    setCursor(index);
                    openLead(row.id);
                  }}
                  className={cn(
                    "h-row cursor-pointer",
                    index === cursor &&
                      "bg-muted/40 outline -outline-offset-1 outline-primary/40",
                  )}
                >
                  <TableCell className="pl-3" data-no-open>
                    <Checkbox
                      checked={row.getIsSelected()}
                      onCheckedChange={() => row.toggleSelected()}
                      aria-label={`Select ${fullName(row.original)}`}
                    />
                  </TableCell>

                  {row.getVisibleCells().map((cell) => (
                    <TableCell
                      key={cell.id}
                      className={cn(
                        "max-w-52 truncate",
                        NUMERIC.has(cell.column.id) &&
                          "text-right font-mono text-muted-foreground tabular-nums",
                        cell.column.id === "company" && "text-muted-foreground",
                      )}
                      title={
                        cell.column.id === "activity"
                          ? (row.original.lastActivitySummary ?? undefined)
                          : undefined
                      }
                    >
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </TableCell>
                  ))}
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground">
        <p aria-live="polite">
          {page.total === 0 ? (
            "No leads"
          ) : (
            <>
              <span className="font-mono tabular-nums">
                {firstOnPage.toLocaleString()}–{lastOnPage.toLocaleString()}
              </span>{" "}
              of{" "}
              <span className="font-mono tabular-nums">
                {page.total.toLocaleString()}
              </span>
              {hasActiveFilters(query) ? (
                <> matching · {facets.totalLeads.toLocaleString()} in the workspace</>
              ) : null}{" "}
              · <span className="font-mono tabular-nums">{page.elapsedMs}ms</span>
            </>
          )}
        </p>

        <div className="flex items-center gap-3">
          {/* Discoverability for the keyboard model. Hidden below `sm` because
              there is no keyboard to use it with, and the space is better
              spent on the pager. */}
          <ul className="hidden items-center gap-2 sm:flex">
            {SHORTCUTS.map((shortcut) => (
              <li key={shortcut.keys} className="flex items-center gap-1">
                <kbd className="rounded border border-border px-1 text-[0.65rem]">
                  {shortcut.keys}
                </kbd>
                <span className="text-[0.65rem]">{shortcut.does}</span>
              </li>
            ))}
          </ul>

          <label className="flex items-center gap-1.5">
            <span>Rows</span>
            <select
              value={query.perPage}
              onChange={(event) =>
                set({ perPage: Number(event.target.value) as LeadQuery["perPage"] })
              }
              className="h-7 rounded-md border border-input bg-transparent px-1.5"
              aria-label="Rows per page"
            >
              {PAGE_SIZES.map((size) => (
                <option key={size} value={size}>
                  {size}
                </option>
              ))}
            </select>
          </label>

          <div className="flex items-center gap-1">
            <Button
              variant="outline"
              size="sm"
              disabled={query.page <= 1}
              onClick={() => set({ page: query.page - 1 })}
            >
              Previous
            </Button>
            <span className="px-1 font-mono tabular-nums">
              {query.page} / {totalPages}
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={query.page >= totalPages}
              onClick={() => set({ page: query.page + 1 })}
            >
              Next
            </Button>
          </div>
        </div>
      </div>

      <LeadDrawer
        leadId={openLeadId}
        facets={facets}
        owners={context.owners}
        campaigns={context.campaigns}
        onClose={() => openLead(null)}
        onNavigate={(direction) => {
          const current = rows.findIndex((row) => row.id === openLeadId);
          const next = rows[current + direction];
          if (next) {
            setCursor(current + direction);
            openLead(next.id);
          }
        }}
      />
    </div>
  );
}

/**
 * A sortable column header.
 *
 * A link, not a button: sorting changes the URL, so it should behave like every
 * other navigation on the page — openable in a tab, followable by the back
 * button. `aria-sort` on the `<th>` is what tells a screen reader the table is
 * ordered and by which column.
 */
function SortableHead({
  sort,
  query,
  hrefFor,
  numeric,
  children,
}: {
  sort: SortKey;
  query: LeadQuery;
  hrefFor: (patch: Partial<LeadQuery>) => string;
  numeric?: boolean;
  children: React.ReactNode;
}): React.JSX.Element {
  const active = query.sort === sort;
  // Clicking the active column flips it; clicking a new one starts descending,
  // because "most recent" and "highest score" are what anyone wants first.
  const nextDir = active && query.dir === "desc" ? "asc" : "desc";

  return (
    <TableHead
      scope="col"
      aria-sort={active ? (query.dir === "asc" ? "ascending" : "descending") : "none"}
      className={cn("font-normal text-muted-foreground", numeric && "text-right")}
    >
      <Link
        href={hrefFor({ sort, dir: nextDir })}
        scroll={false}
        className={cn(
          "inline-flex items-center gap-1 rounded-sm hover:text-foreground",
          numeric && "flex-row-reverse",
          active && "text-foreground",
        )}
      >
        {children}
        {active ? (
          query.dir === "asc" ? (
            <ArrowUpIcon aria-hidden="true" className="size-3" />
          ) : (
            <ArrowDownIcon aria-hidden="true" className="size-3" />
          )
        ) : null}
      </Link>
    </TableHead>
  );
}

/** §7: "Empty states are instructions, not illustrations." */
function EmptyState({ query }: { query: LeadQuery }): React.JSX.Element {
  const { set } = useLeadQuery(query);

  if (hasActiveFilters(query)) {
    return (
      <span className="flex flex-col items-center gap-2">
        <span className="text-sm">No leads match this filter.</span>
        <Button
          variant="outline"
          size="sm"
          onClick={() =>
            set({
              q: "",
              stage: [],
              status: [],
              source: [],
              tag: [],
              untagged: false,
              owner: null,
              companyId: null,
              dnc: null,
              hasEmail: null,
              since: null,
              until: null,
            })
          }
        >
          Clear the filters
        </Button>
      </span>
    );
  }

  return (
    <span className="flex flex-col items-center gap-2">
      <span className="text-sm">No leads yet.</span>
      <span className="flex gap-2">
        <Button size="sm" nativeButton={false} render={<Link href="/leads/import" />}>
          Import a CSV
        </Button>
        <Button
          variant="outline"
          size="sm"
          nativeButton={false}
          render={<Link href="/leads/new" />}
        >
          Add one by hand
        </Button>
      </span>
    </span>
  );
}
