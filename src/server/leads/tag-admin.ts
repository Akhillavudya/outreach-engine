import { inArray } from "drizzle-orm";

import type { ScopedDb } from "@/server/db/scoped";

import { isUniqueViolation } from "./repository";

/**
 * Tag management — `PLAN.md` §8 Phase 3.
 *
 * `tags.name` is `citext` and unique per workspace, so `Priority` and
 * `priority` are one tag. That is what the operator means, and it is what stops
 * a tag list from doubling every time someone types with a different shift key.
 * The consequence here is that a rename which only changes case is a no-op
 * rather than a conflict, and has to be allowed through.
 */

/**
 * Hex colours offered in the picker.
 *
 * Chosen against `globals.css`'s near-black and near-white backgrounds so every
 * one of them clears WCAG 2.2 AA as a chip. §7 also requires that colour is
 * never the only signal, which is why a tag chip always carries its name — the
 * colour is a scanning aid, not the information.
 */
export const TAG_COLORS = [
  "#8b8b8b",
  "#6aa9d8",
  "#5fbf9a",
  "#d9a441",
  "#d97757",
  "#b47ad0",
  "#7f9fd0",
  "#c98fb0",
] as const;

const DEFAULT_COLOR = TAG_COLORS[0];

export type TagResult =
  { ok: true; id: string; name: string; color: string } | { ok: false; error: string };

function validName(name: string): string | null {
  const trimmed = name.trim().replace(/\s+/g, " ");
  if (!trimmed || trimmed.length > 40) return null;
  return trimmed;
}

function validColor(color: string | undefined): string {
  if (!color) return DEFAULT_COLOR;
  return /^#[0-9a-f]{6}$/i.test(color) ? color.toLowerCase() : DEFAULT_COLOR;
}

/**
 * Creates a tag, or returns the existing one with that name.
 *
 * Returning the existing tag rather than an error is the §0 rule 7 reading of
 * "create": the operator's intent is "I want a tag called X to exist", and it
 * now does. The alternative makes them dismiss an error to learn they already
 * got what they asked for.
 */
export async function createTag(
  data: ScopedDb,
  name: string,
  color?: string,
): Promise<TagResult> {
  const clean = validName(name);
  if (!clean)
    return { ok: false, error: "A tag needs a name of 40 characters or fewer." };

  try {
    const created = await data.tags.insert(
      { name: clean, color: validColor(color) },
      "tag.create",
    );
    return { ok: true, id: created.id, name: created.name, color: created.color };
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const existing = await data.tags.findFirst({
      where: (t) => inArray(t.name, [clean]),
    });
    if (!existing) throw error;
    return { ok: true, id: existing.id, name: existing.name, color: existing.color };
  }
}

export async function updateTag(
  data: ScopedDb,
  id: string,
  changes: { name?: string; color?: string },
): Promise<TagResult> {
  const patch: { name?: string; color?: string } = {};

  if (changes.name !== undefined) {
    const clean = validName(changes.name);
    if (!clean)
      return { ok: false, error: "A tag needs a name of 40 characters or fewer." };

    const clash = await data.tags.findFirst({ where: (t) => inArray(t.name, [clean]) });
    // `citext` makes the comparison case-insensitive, so a clash against the
    // tag being renamed is the "changed only the capitalisation" case and is
    // exactly what the operator asked for.
    if (clash && clash.id !== id) {
      return { ok: false, error: `You already have a tag called "${clean}".` };
    }
    patch.name = clean;
  }

  if (changes.color !== undefined) patch.color = validColor(changes.color);

  const updated = await data.tags.update(id, patch, "tag.update");
  if (!updated) return { ok: false, error: "That tag no longer exists." };
  return { ok: true, id: updated.id, name: updated.name, color: updated.color };
}

/**
 * Deletes a tag and every lead's use of it.
 *
 * `leadTags` cascades from `tags`, so no leads are lost — only the label. The
 * UI says how many leads are about to be untagged before this runs, because
 * "delete tag" and "delete the leads with this tag" are one keystroke apart in
 * the operator's head and a long way apart in consequence.
 */
export async function deleteTag(data: ScopedDb, id: string): Promise<boolean> {
  return data.tags.delete(id, "tag.delete");
}
