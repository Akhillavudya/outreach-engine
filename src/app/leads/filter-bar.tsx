"use client";

import { SearchIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { LeadFacets } from "@/server/leads/query";
import {
  EMAIL_STATUSES,
  LEAD_SOURCES,
  LEAD_STAGES,
  activeFilterCount,
  hasActiveFilters,
  type EmailStatus,
  type LeadQuery,
  type LeadSource,
  type LeadStage,
} from "@/server/leads/filters";

import { stageLabel } from "./chips";
import { useLeadQuery } from "./use-lead-query";

/**
 * The filter row above the grid.
 *
 * Everything here writes to the URL and nothing holds its own copy of the
 * filter — except the search box, which does, for the reason explained on
 * {@link SearchBox}.
 */
export function FilterBar({
  query,
  facets,
  owners,
  searchRef,
}: {
  query: LeadQuery;
  facets: LeadFacets;
  owners: { id: string; name: string | null; email: string }[];
  /** Focused by `/`. §7 lists it among the four keyboard shortcuts. */
  searchRef: React.RefObject<HTMLInputElement | null>;
}): React.JSX.Element {
  const { set } = useLeadQuery(query);
  const filterCount = activeFilterCount(query);

  const toggle = <T extends string>(list: T[], value: T): T[] =>
    list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value];

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <SearchBox query={query} inputRef={searchRef} />

        <MultiSelect
          label="Stage"
          selected={query.stage}
          options={LEAD_STAGES.map((stage) => ({
            value: stage,
            label: stageLabel(stage),
            count: facets.stages[stage] ?? 0,
          }))}
          onToggle={(value) => set({ stage: toggle(query.stage, value as LeadStage) })}
          onClear={() => set({ stage: [] })}
        />

        <MultiSelect
          label="Tags"
          selected={query.tag}
          options={facets.tags.map((tag) => ({
            value: tag.id,
            label: tag.name,
            count: tag.count,
            color: tag.color,
          }))}
          onToggle={(value) => set({ tag: toggle(query.tag, value), untagged: false })}
          onClear={() => set({ tag: [], untagged: false })}
          extra={
            <DropdownMenuCheckboxItem
              checked={query.untagged}
              onCheckedChange={() => set({ untagged: !query.untagged, tag: [] })}
            >
              No tags at all
            </DropdownMenuCheckboxItem>
          }
        />

        <MultiSelect
          label="Email"
          selected={query.status}
          options={EMAIL_STATUSES.map((status) => ({
            value: status,
            label: status.replace(/_/g, " "),
          }))}
          onToggle={(value) =>
            set({ status: toggle(query.status, value as EmailStatus) })
          }
          onClear={() => set({ status: [] })}
          extra={
            <>
              <DropdownMenuSeparator />
              <DropdownMenuCheckboxItem
                checked={query.hasEmail === false}
                onCheckedChange={() =>
                  set({ hasEmail: query.hasEmail === false ? null : false })
                }
              >
                No address at all
              </DropdownMenuCheckboxItem>
            </>
          }
        />

        <MultiSelect
          label="Source"
          selected={query.source}
          options={LEAD_SOURCES.map((source) => ({ value: source, label: source }))}
          onToggle={(value) => set({ source: toggle(query.source, value as LeadSource) })}
          onClear={() => set({ source: [] })}
        />

        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button variant="outline" size="sm">
                More
                {query.owner || query.dnc !== null || query.since || query.until ? (
                  <Badge variant="secondary">on</Badge>
                ) : null}
              </Button>
            }
          />
          <DropdownMenuContent align="start" className="w-64">
            <DropdownMenuGroup>
              <DropdownMenuLabel>Owner</DropdownMenuLabel>
              <DropdownMenuCheckboxItem
                checked={query.owner === "none"}
                onCheckedChange={() =>
                  set({ owner: query.owner === "none" ? null : "none" })
                }
              >
                Nobody
              </DropdownMenuCheckboxItem>
              {owners.map((owner) => (
                <DropdownMenuCheckboxItem
                  key={owner.id}
                  checked={query.owner === owner.id}
                  onCheckedChange={() =>
                    set({ owner: query.owner === owner.id ? null : owner.id })
                  }
                >
                  {owner.name ?? owner.email}
                </DropdownMenuCheckboxItem>
              ))}
            </DropdownMenuGroup>

            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel>Contactable</DropdownMenuLabel>
              <DropdownMenuCheckboxItem
                checked={query.dnc === true}
                onCheckedChange={() => set({ dnc: query.dnc === true ? null : true })}
              >
                Do-not-contact only
              </DropdownMenuCheckboxItem>
              <DropdownMenuCheckboxItem
                checked={query.dnc === false}
                onCheckedChange={() => set({ dnc: query.dnc === false ? null : false })}
              >
                Contactable only
              </DropdownMenuCheckboxItem>
            </DropdownMenuGroup>

            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel>Added between</DropdownMenuLabel>
              <div className="flex flex-col gap-2 p-2">
                <div className="flex flex-col gap-1">
                  <Label htmlFor="filter-since" className="text-xs text-muted-foreground">
                    From
                  </Label>
                  <Input
                    id="filter-since"
                    type="date"
                    value={query.since ?? ""}
                    onChange={(event) => set({ since: event.target.value || null })}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <Label htmlFor="filter-until" className="text-xs text-muted-foreground">
                    To
                  </Label>
                  <Input
                    id="filter-until"
                    type="date"
                    value={query.until ?? ""}
                    onChange={(event) => set({ until: event.target.value || null })}
                  />
                </div>
              </div>
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>

        {hasActiveFilters(query) ? (
          <Button
            variant="ghost"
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
            <XIcon aria-hidden="true" />
            Clear {filterCount} {filterCount === 1 ? "filter" : "filters"}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The search box.
 *
 * This is the one control that keeps local state, and it has to. The URL is
 * updated on a debounce, so between keystrokes the box's value and the URL's
 * genuinely differ — driving the input from the URL would make it drop
 * characters typed during a round trip, which is the single most irritating
 * bug a search box can have.
 *
 * The `key` on the outer input resets that local state when the URL changes
 * from elsewhere, so picking a saved view or hitting back still updates the box.
 */
function SearchBox({
  query,
  inputRef,
}: {
  query: LeadQuery;
  inputRef: React.RefObject<HTMLInputElement | null>;
}): React.JSX.Element {
  const { set } = useLeadQuery(query);
  const [value, setValue] = useState(query.q);
  const committed = useRef(query.q);

  // Adopt an externally-driven change (a saved view, the back button), but not
  // the echo of this box's own commit — that would fight the user's typing.
  useEffect(() => {
    if (query.q !== committed.current) {
      committed.current = query.q;
      setValue(query.q);
    }
  }, [query.q]);

  useEffect(() => {
    if (value === committed.current) return;
    const timer = setTimeout(() => {
      committed.current = value;
      set({ q: value });
    }, 250);
    return () => clearTimeout(timer);
  }, [value, set]);

  return (
    <div className="relative min-w-52 flex-1 sm:max-w-72">
      <SearchIcon
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground"
      />
      <Input
        ref={inputRef}
        type="search"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            committed.current = value;
            set({ q: value });
          }
          if (event.key === "Escape") event.currentTarget.blur();
        }}
        placeholder="Search names, emails, companies"
        aria-label="Search leads"
        className="pl-7"
      />
    </div>
  );
}

interface Option {
  value: string;
  label: string;
  count?: number;
  color?: string;
}

function MultiSelect({
  label,
  selected,
  options,
  onToggle,
  onClear,
  extra,
}: {
  label: string;
  selected: string[];
  options: Option[];
  onToggle: (value: string) => void;
  onClear: () => void;
  extra?: React.ReactNode;
}): React.JSX.Element {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button variant="outline" size="sm">
            {label}
            {selected.length > 0 ? (
              <Badge variant="secondary">{selected.length}</Badge>
            ) : null}
          </Button>
        }
      />
      <DropdownMenuContent align="start" className="max-h-80 w-56 overflow-y-auto">
        {options.map((option) => (
          <DropdownMenuCheckboxItem
            key={option.value}
            checked={selected.includes(option.value)}
            onCheckedChange={() => onToggle(option.value)}
          >
            <span className="flex flex-1 items-center gap-2 truncate">
              {option.color ? (
                <span
                  aria-hidden="true"
                  className="size-2 shrink-0 rounded-full"
                  style={{ backgroundColor: option.color }}
                />
              ) : null}
              <span className="truncate">{option.label}</span>
            </span>
            {option.count !== undefined ? (
              <span className="ml-2 font-mono text-xs text-muted-foreground tabular-nums">
                {option.count}
              </span>
            ) : null}
          </DropdownMenuCheckboxItem>
        ))}
        {extra}
        {selected.length > 0 ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={onClear}>
              Clear {label.toLowerCase()}
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Re-exported so the grid's select-all header can use the same control. */
export { Checkbox };
