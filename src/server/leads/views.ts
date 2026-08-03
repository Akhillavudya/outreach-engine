import { asc, inArray } from "drizzle-orm";

import type { ScopedDb } from "@/server/db/scoped";

import {
  fromSavedViewQuery,
  leadQueryToHref,
  toSavedViewQuery,
  type LeadQuery,
} from "./filters";

/**
 * Saved views — `PLAN.md` §8 Phase 3.
 *
 * A view is a name for a filter, stored server-side (see `DECISIONS.md` D17).
 * What it deliberately does *not* store is the page number: see the comment on
 * the `savedViews` table.
 */

export interface SavedView {
  id: string;
  name: string;
  position: number;
  query: LeadQuery;
  /** Ready to put in an `href`, so the views bar is ordinary links. */
  href: string;
}

/**
 * The views bar, in order.
 *
 * A stored view whose payload no longer parses is dropped rather than surfaced
 * as an error: `fromSavedViewQuery` already falls back to the empty query, and
 * a view called "Replied last week" that silently becomes "everything" would
 * be worse than one that is simply gone. This only arises if a filter is
 * removed from the schema in a later phase.
 */
export async function listSavedViews(data: ScopedDb): Promise<SavedView[]> {
  const rows = await data.savedViews.findMany({
    orderBy: (t) => [asc(t.position), asc(t.name)],
  });

  return rows.map((row) => {
    const query = fromSavedViewQuery(row.query);
    return {
      id: row.id,
      name: row.name,
      position: row.position,
      query,
      href: leadQueryToHref(query),
    };
  });
}

export type SaveViewResult = { ok: true; view: SavedView } | { ok: false; error: string };

/**
 * Creates a view, or updates the one already using that name.
 *
 * §0 rule 7: the `unique (workspaceId, name)` index is the idempotency
 * mechanism, and "save" over an existing name is an update rather than a
 * refusal — the operator adjusting a filter and saving it again means "this is
 * what that view is now", not "make me a second one".
 */
export async function saveView(
  data: ScopedDb,
  name: string,
  query: LeadQuery,
): Promise<SaveViewResult> {
  const trimmed = name.trim();
  if (!trimmed) return { ok: false, error: "Give the view a name." };
  if (trimmed.length > 60) {
    return { ok: false, error: "That name is too long — 60 characters at most." };
  }

  const payload = toSavedViewQuery(query);

  const existing = await data.savedViews.findFirst({
    where: (t) => inArray(t.name, [trimmed]),
  });

  if (existing) {
    const updated = await data.savedViews.update(
      existing.id,
      { query: payload },
      "saved_view.update",
    );
    if (!updated) return { ok: false, error: "That view was removed. Save it again." };
    return { ok: true, view: toView(updated) };
  }

  const count = await data.savedViews.count();
  if (count >= MAX_VIEWS) {
    return {
      ok: false,
      error: `You already have ${MAX_VIEWS} saved views. Delete one before saving another.`,
    };
  }

  const created = await data.savedViews.insert(
    { name: trimmed, query: payload, position: count },
    "saved_view.create",
  );
  return { ok: true, view: toView(created) };
}

/**
 * A ceiling on the views bar, not on the database.
 *
 * Past a couple of dozen the bar stops being a bar and the operator is
 * scanning a list to find a filter they could have retyped faster.
 */
export const MAX_VIEWS = 24;

function toView(row: {
  id: string;
  name: string;
  position: number;
  query: unknown;
}): SavedView {
  const query = fromSavedViewQuery(row.query);
  return {
    id: row.id,
    name: row.name,
    position: row.position,
    query,
    href: leadQueryToHref(query),
  };
}

export async function renameView(
  data: ScopedDb,
  id: string,
  name: string,
): Promise<SaveViewResult> {
  const trimmed = name.trim();
  if (!trimmed) return { ok: false, error: "Give the view a name." };

  const clash = await data.savedViews.findFirst({
    where: (t) => inArray(t.name, [trimmed]),
  });
  if (clash && clash.id !== id) {
    return { ok: false, error: `You already have a view called "${trimmed}".` };
  }

  const updated = await data.savedViews.update(
    id,
    { name: trimmed },
    "saved_view.rename",
  );
  if (!updated) return { ok: false, error: "That view no longer exists." };
  return { ok: true, view: toView(updated) };
}

export async function deleteView(data: ScopedDb, id: string): Promise<boolean> {
  return data.savedViews.delete(id, "saved_view.delete");
}
