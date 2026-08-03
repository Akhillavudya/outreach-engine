"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { requireSession } from "@/server/auth";
import { leadEnrollments, type LeadEnrollment } from "@/server/db/queries/campaigns";
import { scopedDb } from "@/server/db/scoped";

import { recordActivity } from "./activity";
import {
  bulkAddTags,
  bulkDelete,
  bulkEnrol,
  bulkRemoveTags,
  bulkSetStage,
  bulkSuppress,
  type BulkResult,
} from "./bulk";
import { LEAD_STAGES, leadQuerySchema, type LeadQuery } from "./filters";
import { getLeadDetail, getLeadTimeline, listMatchingLeadIds } from "./query";
import { createTag, deleteTag, updateTag, type TagResult } from "./tag-admin";
import { deleteView, renameView, saveView, type SaveViewResult } from "./views";
import type { LeadDetail, TimelineEntry } from "./query";

/**
 * Server actions for the lead grid — `PLAN.md` §8 Phase 3.
 *
 * Every one of these re-derives the workspace from the session and never
 * accepts it as an argument. §0 rule 9's guarantee is only worth something if
 * the workspace cannot be chosen by the caller, and a Server Action's arguments
 * are as much attacker-controlled input as a request body is — they arrive over
 * the network from the browser.
 *
 * Errors come back as values rather than thrown. A bulk action that fails
 * halfway needs to tell the operator what did and did not happen, and an
 * exception crossing the action boundary becomes a generic digest with none of
 * that detail in it.
 */

const idsSchema = z.array(z.uuid()).min(1).max(10_000);

/** Selection plus the filter it came from, so "all matching" resolves server-side. */
const selectionSchema = z.union([
  z.object({ mode: z.literal("ids"), ids: idsSchema }),
  z.object({ mode: z.literal("matching"), query: z.looseObject({}) }),
]);

export type Selection = z.infer<typeof selectionSchema>;

export type ActionResult<T> = { ok: true; data: T } | { ok: false; error: string };

function failure(error: unknown): { ok: false; error: string } {
  const message = error instanceof Error ? error.message : String(error);
  return { ok: false, error: message };
}

/**
 * Resolves a selection to lead ids.
 *
 * "Select all 4,312 matching" cannot ship 4,312 ids through a form, and must
 * not be re-run from a filter the browser supplies verbatim — so the filter is
 * re-parsed through `leadQuerySchema` here and the ids are found server-side,
 * inside the workspace scope.
 */
async function resolveSelection(
  data: ReturnType<typeof scopedDb>,
  selection: Selection,
): Promise<string[]> {
  if (selection.mode === "ids") return selection.ids;
  const query: LeadQuery = leadQuerySchema.parse(selection.query);
  return listMatchingLeadIds(data, query);
}

async function withSelection(
  selection: unknown,
  run: (data: ReturnType<typeof scopedDb>, ids: string[]) => Promise<BulkResult>,
): Promise<ActionResult<BulkResult>> {
  const parsed = selectionSchema.safeParse(selection);
  if (!parsed.success) return { ok: false, error: "That selection is no longer valid." };

  try {
    const session = await requireSession();
    const data = scopedDb(session.workspaceId, { userId: session.userId });
    const ids = await resolveSelection(data, parsed.data);
    const result = await run(data, ids);
    revalidatePath("/leads");
    return { ok: true, data: result };
  } catch (error) {
    return failure(error);
  }
}

export async function addTagsAction(
  selection: unknown,
  tagIds: string[],
): Promise<ActionResult<BulkResult>> {
  const tags = z.array(z.uuid()).min(1).safeParse(tagIds);
  if (!tags.success) return { ok: false, error: "Pick at least one tag." };
  return withSelection(selection, (data, ids) => bulkAddTags(data, ids, tags.data));
}

export async function removeTagsAction(
  selection: unknown,
  tagIds: string[],
): Promise<ActionResult<BulkResult>> {
  const tags = z.array(z.uuid()).min(1).safeParse(tagIds);
  if (!tags.success) return { ok: false, error: "Pick at least one tag." };
  return withSelection(selection, (data, ids) => bulkRemoveTags(data, ids, tags.data));
}

export async function setStageAction(
  selection: unknown,
  stage: string,
): Promise<ActionResult<BulkResult>> {
  const parsed = z.enum(LEAD_STAGES).safeParse(stage);
  if (!parsed.success) return { ok: false, error: "That is not a stage." };
  return withSelection(selection, (data, ids) => bulkSetStage(data, ids, parsed.data));
}

export async function suppressAction(
  selection: unknown,
  reason = "manual",
): Promise<ActionResult<BulkResult>> {
  const parsed = z
    .enum(["unsubscribed", "hard_bounce", "complaint", "manual", "competitor"])
    .safeParse(reason);
  if (!parsed.success) return { ok: false, error: "That is not a suppression reason." };
  return withSelection(selection, (data, ids) => bulkSuppress(data, ids, parsed.data));
}

/**
 * @param alsoSuppress §3.2's erasure-request path. See `bulkDelete` for why
 *   this is asked for rather than assumed.
 */
export async function deleteLeadsAction(
  selection: unknown,
  alsoSuppress: boolean,
): Promise<ActionResult<BulkResult>> {
  return withSelection(selection, (data, ids) =>
    bulkDelete(data, ids, Boolean(alsoSuppress)),
  );
}

export async function enrolAction(
  selection: unknown,
  campaignId: string,
): Promise<ActionResult<BulkResult>> {
  const parsed = z.uuid().safeParse(campaignId);
  if (!parsed.success) return { ok: false, error: "Pick a campaign." };
  return withSelection(selection, (data, ids) => bulkEnrol(data, ids, parsed.data));
}

export interface LeadDetailPayload {
  lead: LeadDetail;
  timeline: TimelineEntry[];
  /** Which sequences this lead is in, and where each one has got to. */
  enrollments: LeadEnrollment[];
}

/**
 * The drawer's contents.
 *
 * Fetched on open rather than shipped with every grid page: 50 rows × a full
 * timeline each would be most of the database for a drawer the operator opens
 * one of.
 */
export async function getLeadDetailAction(
  leadId: string,
): Promise<ActionResult<LeadDetailPayload>> {
  const parsed = z.uuid().safeParse(leadId);
  if (!parsed.success) return { ok: false, error: "That is not a lead id." };

  try {
    const session = await requireSession();
    const data = scopedDb(session.workspaceId, { userId: session.userId });
    const lead = await getLeadDetail(data, parsed.data);
    // Null here means "not in this workspace" as well as "does not exist", and
    // the two are deliberately indistinguishable to the caller.
    if (!lead) return { ok: false, error: "That lead no longer exists." };
    const [timeline, enrollments] = await Promise.all([
      getLeadTimeline(data, parsed.data),
      leadEnrollments(session.workspaceId, parsed.data),
    ]);
    return { ok: true, data: { lead, timeline, enrollments } };
  } catch (error) {
    return failure(error);
  }
}

const leadPatchSchema = z.object({
  stage: z.enum(LEAD_STAGES).optional(),
  ownerId: z.uuid().nullable().optional(),
  notes: z.string().max(10_000).nullable().optional(),
  doNotContact: z.boolean().optional(),
});

/** Single-lead edits from the drawer. Each field writes its own timeline entry. */
export async function updateLeadAction(
  leadId: string,
  patch: unknown,
): Promise<ActionResult<{ leadId: string }>> {
  const id = z.uuid().safeParse(leadId);
  const parsed = leadPatchSchema.safeParse(patch);
  if (!id.success || !parsed.success) {
    return { ok: false, error: "That change could not be applied." };
  }

  try {
    const session = await requireSession();
    const data = scopedDb(session.workspaceId, { userId: session.userId });

    const before = await data.leads.findById(id.data);
    if (!before) return { ok: false, error: "That lead no longer exists." };

    const updated = await data.leads.update(id.data, parsed.data, "lead.update");
    if (!updated) return { ok: false, error: "That lead no longer exists." };

    if (parsed.data.stage && parsed.data.stage !== before.stage) {
      await recordActivity(data, {
        leadId: id.data,
        type: "stage_changed",
        summary: `Stage changed from ${before.stage} to ${parsed.data.stage}.`,
        metadata: { from: before.stage, to: parsed.data.stage },
      });
    }
    if (parsed.data.ownerId !== undefined && parsed.data.ownerId !== before.ownerId) {
      await recordActivity(data, {
        leadId: id.data,
        type: "owner_changed",
        summary: parsed.data.ownerId ? "Owner changed." : "Owner cleared.",
      });
    }
    if (
      parsed.data.doNotContact !== undefined &&
      parsed.data.doNotContact !== before.doNotContact
    ) {
      await recordActivity(data, {
        leadId: id.data,
        type: "do_not_contact_set",
        summary: parsed.data.doNotContact
          ? "Marked do-not-contact. Nothing will be sent to this lead."
          : "Do-not-contact cleared.",
      });
    }
    if (parsed.data.notes !== undefined && parsed.data.notes !== before.notes) {
      await recordActivity(data, {
        leadId: id.data,
        type: "note_changed",
        summary: "Notes updated.",
      });
    }

    revalidatePath("/leads");
    return { ok: true, data: { leadId: id.data } };
  } catch (error) {
    return failure(error);
  }
}

/** Tags on one lead, from the drawer. Reuses the bulk path so both write activities. */
export async function setLeadTagsAction(
  leadId: string,
  add: string[],
  remove: string[],
): Promise<ActionResult<BulkResult>> {
  const id = z.uuid().safeParse(leadId);
  if (!id.success) return { ok: false, error: "That is not a lead id." };

  try {
    const session = await requireSession();
    const data = scopedDb(session.workspaceId, { userId: session.userId });

    let result: BulkResult = { changed: 0, skipped: 0, message: "Nothing changed." };
    if (add.length) result = await bulkAddTags(data, [id.data], add);
    if (remove.length) result = await bulkRemoveTags(data, [id.data], remove);

    revalidatePath("/leads");
    return { ok: true, data: result };
  } catch (error) {
    return failure(error);
  }
}

export async function createTagAction(
  name: string,
  color?: string,
): Promise<ActionResult<TagResult>> {
  try {
    const session = await requireSession();
    const data = scopedDb(session.workspaceId, { userId: session.userId });
    const result = await createTag(data, name, color);
    revalidatePath("/leads");
    return { ok: true, data: result };
  } catch (error) {
    return failure(error);
  }
}

export async function updateTagAction(
  tagId: string,
  changes: { name?: string; color?: string },
): Promise<ActionResult<TagResult>> {
  const id = z.uuid().safeParse(tagId);
  if (!id.success) return { ok: false, error: "That is not a tag." };

  try {
    const session = await requireSession();
    const data = scopedDb(session.workspaceId, { userId: session.userId });
    const result = await updateTag(data, id.data, changes);
    revalidatePath("/leads");
    return { ok: true, data: result };
  } catch (error) {
    return failure(error);
  }
}

export async function deleteTagAction(tagId: string): Promise<ActionResult<boolean>> {
  const id = z.uuid().safeParse(tagId);
  if (!id.success) return { ok: false, error: "That is not a tag." };

  try {
    const session = await requireSession();
    const data = scopedDb(session.workspaceId, { userId: session.userId });
    const removed = await deleteTag(data, id.data);
    revalidatePath("/leads");
    return { ok: true, data: removed };
  } catch (error) {
    return failure(error);
  }
}

export async function saveViewAction(
  name: string,
  query: unknown,
): Promise<ActionResult<SaveViewResult>> {
  const parsed = leadQuerySchema.safeParse(query);
  if (!parsed.success) return { ok: false, error: "That filter could not be saved." };

  try {
    const session = await requireSession();
    const data = scopedDb(session.workspaceId, { userId: session.userId });
    const result = await saveView(data, name, parsed.data);
    revalidatePath("/leads");
    return { ok: true, data: result };
  } catch (error) {
    return failure(error);
  }
}

export async function renameViewAction(
  viewId: string,
  name: string,
): Promise<ActionResult<SaveViewResult>> {
  const id = z.uuid().safeParse(viewId);
  if (!id.success) return { ok: false, error: "That view no longer exists." };

  try {
    const session = await requireSession();
    const data = scopedDb(session.workspaceId, { userId: session.userId });
    const result = await renameView(data, id.data, name);
    revalidatePath("/leads");
    return { ok: true, data: result };
  } catch (error) {
    return failure(error);
  }
}

export async function deleteViewAction(viewId: string): Promise<ActionResult<boolean>> {
  const id = z.uuid().safeParse(viewId);
  if (!id.success) return { ok: false, error: "That view no longer exists." };

  try {
    const session = await requireSession();
    const data = scopedDb(session.workspaceId, { userId: session.userId });
    const removed = await deleteView(data, id.data);
    revalidatePath("/leads");
    return { ok: true, data: removed };
  } catch (error) {
    return failure(error);
  }
}
