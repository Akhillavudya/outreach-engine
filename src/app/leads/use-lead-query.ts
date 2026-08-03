"use client";

import { usePathname, useRouter } from "next/navigation";
import { useCallback, useTransition } from "react";

import { leadQueryToHref, type LeadQuery } from "@/server/leads/filters";

/**
 * The grid's URL state — `PLAN.md` §8 Phase 3: "filtering via URL state".
 *
 * The URL is the only place the filter lives. There is no `useState` mirror of
 * it, because every copy would be a chance for the two to disagree: the grid
 * would show rows for one filter while the address bar described another, and
 * the operator would paste a link that opens something they were not looking
 * at.
 *
 * `router.push` to a URL the server renders, rather than a client-side refetch.
 * The rows come from a Server Component, so a navigation *is* the refetch —
 * and it gets the back button, shareable links, and a restored scroll position
 * for free, none of which a `fetch` in an effect would.
 *
 * @returns `pending` while the server is producing the next page, so the grid
 *   can dim rather than blank. §7: this is a tool someone stares at for hours,
 *   and a table that disappears on every keystroke is exhausting.
 */
export function useLeadQuery(query: LeadQuery): {
  set: (patch: Partial<LeadQuery>) => void;
  pending: boolean;
  hrefFor: (patch: Partial<LeadQuery>) => string;
} {
  const router = useRouter();
  const pathname = usePathname();
  const [pending, startTransition] = useTransition();

  /**
   * Any change to the filter returns to page one.
   *
   * Not doing this is the classic pagination bug: narrow the filter from page
   * six of eight, land on page six of two, and see an empty table that looks
   * like the filter matched nothing. `page` itself is exempt, and so is
   * `perPage` — resizing the page while on page six should not also throw away
   * where the operator was.
   */
  const withPageReset = useCallback(
    (patch: Partial<LeadQuery>): LeadQuery => {
      const resets = Object.keys(patch).some(
        (key) => key !== "page" && key !== "perPage",
      );
      return { ...query, ...patch, ...(resets ? { page: 1 } : {}) };
    },
    [query],
  );

  const hrefFor = useCallback(
    (patch: Partial<LeadQuery>) => leadQueryToHref(withPageReset(patch), pathname),
    [pathname, withPageReset],
  );

  const set = useCallback(
    (patch: Partial<LeadQuery>) => {
      const href = leadQueryToHref(withPageReset(patch), pathname);
      startTransition(() => {
        // `scroll: false` so adjusting a filter does not yank a long table back
        // to the top — the operator is usually looking at a row, not the header.
        router.push(href, { scroll: false });
      });
    },
    [pathname, router, withPageReset],
  );

  return { set, pending, hrefFor };
}
