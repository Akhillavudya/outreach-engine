import { and, inArray } from "drizzle-orm";

import type { ScopedDb } from "@/server/db/scoped";

import { recordActivities } from "./activity";
import { emailDomain } from "./normalise";
import { hashEmail } from "./suppression";
import type { LeadStage } from "./filters";

/**
 * Bulk actions on a selection — `PLAN.md` §8 Phase 3: "Bulk actions (tag,
 * stage, enrol, suppress, delete)."
 *
 * Every one of these runs inside a single `data.transaction`, which is what
 * makes them safe to describe to the operator as one action. A bulk stage
 * change that half-applied would leave the grid showing two stages for a
 * selection the operator thinks of as one thing, with no record of where the
 * boundary fell.
 *
 * The audit trail comes for free — `scopedDb` writes an `auditLog` row per
 * mutation inside the same transaction — but the *timeline* does not, so every
 * action here also calls {@link recordActivities}. §4: "every state change in
 * the system writes here." A stage that changed with nothing on the lead's
 * timeline to say why is the failure mode this exists to prevent.
 */

/**
 * The most leads one action may touch.
 *
 * Not a technical ceiling — it is the point past which "undo" stops being a
 * realistic offer. The UI states the number rather than silently truncating,
 * because a selection that quietly shrinks is worse than one that is refused.
 */
export const BULK_ACTION_LIMIT = 5_000;

/** Rows per `insertMany`, well under Postgres's 65,535-parameter statement cap. */
const WRITE_CHUNK = 500;

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export interface BulkResult {
  /** Leads the action actually changed. Excludes ones already in that state. */
  changed: number;
  /** Leads in the selection the action did not apply to, with a reason. */
  skipped: number;
  message: string;
}

function tooMany(count: number): BulkResult {
  return {
    changed: 0,
    skipped: count,
    message: `That is ${count.toLocaleString()} leads — more than the ${BULK_ACTION_LIMIT.toLocaleString()} one action can cover. Narrow the filter and run it in batches.`,
  };
}

/**
 * Narrows a selection to the leads that genuinely exist in this workspace.
 *
 * The ids arrive from the browser. `scopedDb` already guarantees a foreign id
 * matches nothing, so this is not the tenancy boundary — it is what lets the
 * result say "412 of the 500 you selected", rather than reporting success for
 * rows that were never touched.
 */
async function existingIds(
  data: ScopedDb,
  leadIds: readonly string[],
): Promise<string[]> {
  const found: string[] = [];
  for (const group of chunk(leadIds, WRITE_CHUNK)) {
    const rows = await data.leads.findMany({ where: (t) => inArray(t.id, group) });
    for (const row of rows) found.push(row.id);
  }
  return found;
}

/** Adds tags, ignoring leads that already carry them. */
export async function bulkAddTags(
  data: ScopedDb,
  leadIds: readonly string[],
  tagIds: readonly string[],
): Promise<BulkResult> {
  if (leadIds.length > BULK_ACTION_LIMIT) return tooMany(leadIds.length);
  if (leadIds.length === 0 || tagIds.length === 0) {
    return { changed: 0, skipped: 0, message: "Nothing to tag." };
  }

  return data.transaction(async (tx) => {
    const ids = await existingIds(tx, leadIds);
    const tags = await tx.tags.findMany({ where: (t) => inArray(t.id, [...tagIds]) });
    if (ids.length === 0 || tags.length === 0) {
      return { changed: 0, skipped: leadIds.length, message: "Nothing to tag." };
    }

    // Read what is already there rather than inserting and catching the unique
    // violation: a conflict per already-tagged lead would abort the whole
    // transaction, and re-tagging a selection that mostly already has the tag
    // is the normal case, not the exception.
    const existing = new Set<string>();
    for (const group of chunk(ids, WRITE_CHUNK)) {
      const rows = await tx.leadTags.findMany({
        where: (t) =>
          and(
            inArray(t.leadId, group),
            inArray(
              t.tagId,
              tags.map((tag) => tag.id),
            ),
          ),
      });
      for (const row of rows) existing.add(`${row.leadId}:${row.tagId}`);
    }

    const pairs = ids.flatMap((leadId) =>
      tags
        .filter((tag) => !existing.has(`${leadId}:${tag.id}`))
        .map((tag) => ({ leadId, tagId: tag.id })),
    );

    for (const group of chunk(pairs, WRITE_CHUNK)) {
      await tx.leadTags.insertMany(group, "lead.tag_added");
    }

    const touched = [...new Set(pairs.map((pair) => pair.leadId))];
    const names = tags.map((tag) => tag.name).join(", ");
    await recordActivities(tx, touched, "tag_added", () => `Tagged ${names}.`, {
      metadata: { tagIds: tags.map((tag) => tag.id) },
    });

    return {
      changed: touched.length,
      skipped: ids.length - touched.length,
      message: touched.length
        ? `Tagged ${touched.length.toLocaleString()} ${touched.length === 1 ? "lead" : "leads"} with ${names}.`
        : `Every selected lead already had ${names}.`,
    };
  });
}

export async function bulkRemoveTags(
  data: ScopedDb,
  leadIds: readonly string[],
  tagIds: readonly string[],
): Promise<BulkResult> {
  if (leadIds.length > BULK_ACTION_LIMIT) return tooMany(leadIds.length);
  if (leadIds.length === 0 || tagIds.length === 0) {
    return { changed: 0, skipped: 0, message: "Nothing to untag." };
  }

  return data.transaction(async (tx) => {
    const tags = await tx.tags.findMany({ where: (t) => inArray(t.id, [...tagIds]) });
    if (tags.length === 0) {
      return { changed: 0, skipped: leadIds.length, message: "Nothing to untag." };
    }

    const doomed: { id: string; leadId: string }[] = [];
    for (const group of chunk(leadIds, WRITE_CHUNK)) {
      const rows = await tx.leadTags.findMany({
        where: (t) =>
          and(
            inArray(t.leadId, group),
            inArray(
              t.tagId,
              tags.map((tag) => tag.id),
            ),
          ),
      });
      for (const row of rows) doomed.push({ id: row.id, leadId: row.leadId });
    }

    for (const row of doomed) await tx.leadTags.delete(row.id, "lead.tag_removed");

    const touched = [...new Set(doomed.map((row) => row.leadId))];
    const names = tags.map((tag) => tag.name).join(", ");
    await recordActivities(tx, touched, "tag_removed", () => `Removed tag ${names}.`, {
      metadata: { tagIds: tags.map((tag) => tag.id) },
    });

    return {
      changed: touched.length,
      skipped: leadIds.length - touched.length,
      message: touched.length
        ? `Removed ${names} from ${touched.length.toLocaleString()} ${touched.length === 1 ? "lead" : "leads"}.`
        : `None of the selected leads had ${names}.`,
    };
  });
}

/**
 * Moves a selection to a stage.
 *
 * `unsubscribed` and `bounced` are refused. Those two are consequences the
 * system records when they happen — a reply, a webhook — and setting them by
 * hand would tell the sending engine a lead unsubscribed when nobody did.
 * Suppression is the operator-facing way to say "never contact this person",
 * and it is a different action with a different, permanent effect.
 */
const MANUAL_STAGES = new Set<string>([
  "new",
  "researching",
  "ready",
  "contacted",
  "opened",
  "replied",
  "positive",
  "meeting_scheduled",
  "won",
  "lost",
]);

export async function bulkSetStage(
  data: ScopedDb,
  leadIds: readonly string[],
  stage: LeadStage,
): Promise<BulkResult> {
  if (leadIds.length > BULK_ACTION_LIMIT) return tooMany(leadIds.length);
  if (!MANUAL_STAGES.has(stage)) {
    return {
      changed: 0,
      skipped: leadIds.length,
      message: `"${stage}" is set by the system when it happens, not by hand. Use the suppression list to stop contacting someone.`,
    };
  }

  return data.transaction(async (tx) => {
    const rows: { id: string; stage: string }[] = [];
    for (const group of chunk(leadIds, WRITE_CHUNK)) {
      const found = await tx.leads.findMany({ where: (t) => inArray(t.id, group) });
      for (const row of found) rows.push({ id: row.id, stage: row.stage });
    }

    const changing = rows.filter((row) => row.stage !== stage);
    const previous = new Map(changing.map((row) => [row.id, row.stage]));

    for (const row of changing) {
      await tx.leads.update(row.id, { stage }, "lead.stage_changed");
    }

    await recordActivities(
      tx,
      changing.map((row) => row.id),
      "stage_changed",
      (leadId) => `Stage changed from ${previous.get(leadId) ?? "unknown"} to ${stage}.`,
      { metadata: { stage } },
    );

    return {
      changed: changing.length,
      skipped: rows.length - changing.length,
      message: changing.length
        ? `Moved ${changing.length.toLocaleString()} ${changing.length === 1 ? "lead" : "leads"} to ${stage}.`
        : `Every selected lead was already at ${stage}.`,
    };
  });
}

/**
 * Suppresses a selection — §3.2.
 *
 * Three things happen together, and all three are needed for the promise to
 * hold: the address is hashed onto the suppression list so it can never be
 * re-imported, `doNotContact` is set so the send chain refuses it, and the
 * timeline records it so the operator can see later why this lead went quiet.
 *
 * The lead row itself survives. Suppression means "never contact"; deletion is
 * a separate, destructive answer to a different question.
 */
export async function bulkSuppress(
  data: ScopedDb,
  leadIds: readonly string[],
  reason:
    "unsubscribed" | "hard_bounce" | "complaint" | "manual" | "competitor" = "manual",
  notes?: string,
): Promise<BulkResult> {
  if (leadIds.length > BULK_ACTION_LIMIT) return tooMany(leadIds.length);
  if (leadIds.length === 0)
    return { changed: 0, skipped: 0, message: "Nothing selected." };

  return data.transaction(async (tx) => {
    const rows: { id: string; email: string | null; doNotContact: boolean }[] = [];
    for (const group of chunk(leadIds, WRITE_CHUNK)) {
      const found = await tx.leads.findMany({ where: (t) => inArray(t.id, group) });
      for (const row of found) {
        rows.push({ id: row.id, email: row.email, doNotContact: row.doNotContact });
      }
    }

    const withEmail = rows.filter((row) => row.email);
    const hashes = new Map<string, string>();
    for (const row of withEmail) {
      if (row.email) hashes.set(hashEmail(row.email), row.email);
    }

    // Already-suppressed addresses are skipped rather than inserted and caught:
    // the unique index would abort the transaction, and re-suppressing an
    // address that is already on the list is a no-op the operator expects to
    // succeed quietly.
    const known = new Set<string>();
    for (const group of chunk([...hashes.keys()], WRITE_CHUNK)) {
      const found = await tx.suppressions.findMany({
        where: (t) => inArray(t.emailHash, group),
      });
      for (const row of found) known.add(row.emailHash);
    }

    const additions = [...hashes.entries()]
      .filter(([hash]) => !known.has(hash))
      .map(([hash, email]) => ({
        emailHash: hash,
        domain: emailDomain(email) ?? null,
        reason,
        notes: notes ?? null,
      }));

    for (const group of chunk(additions, WRITE_CHUNK)) {
      await tx.suppressions.insertMany(group, "suppression.create");
    }

    for (const row of rows) {
      if (!row.doNotContact) {
        await tx.leads.update(row.id, { doNotContact: true }, "lead.suppressed");
      }
    }

    await recordActivities(
      tx,
      rows.map((row) => row.id),
      "suppressed",
      () => `Suppressed (${reason}). This address will not be contacted or re-imported.`,
      { metadata: { reason } },
    );

    const withoutEmail = rows.length - withEmail.length;
    return {
      changed: rows.length,
      skipped: leadIds.length - rows.length,
      message:
        withoutEmail > 0
          ? `Suppressed ${rows.length.toLocaleString()}. ${withoutEmail.toLocaleString()} had no email address, so they are marked do-not-contact but nothing was added to the list.`
          : `Suppressed ${rows.length.toLocaleString()} ${rows.length === 1 ? "address" : "addresses"}. They cannot be contacted or re-imported.`,
    };
  });
}

/**
 * Deletes a selection.
 *
 * `suppressAfterwards` is the difference between the two reasons anyone deletes
 * leads, and it is deliberately not a default:
 *
 * - **Junk cleanup** — a bad import, a wrong file. Suppressing here would make
 *   the addresses permanently un-importable, so the operator's fix for their
 *   own mistake would create a worse one they cannot undo.
 * - **A data-subject erasure request** — §3.2: "genuinely purge the lead,
 *   messages, replies, and AI generations, while leaving an anonymised
 *   suppression hash so the address is never re-imported." That is exactly
 *   this flag, and it must be asked for explicitly.
 *
 * Messages, replies, activities, enrolments and AI generations all cascade from
 * `leads`, so the purge half needs no extra work — which is a property
 * `tests/integration/database.test.ts` already asserts.
 */
export async function bulkDelete(
  data: ScopedDb,
  leadIds: readonly string[],
  suppressAfterwards: boolean,
): Promise<BulkResult> {
  if (leadIds.length > BULK_ACTION_LIMIT) return tooMany(leadIds.length);
  if (leadIds.length === 0)
    return { changed: 0, skipped: 0, message: "Nothing selected." };

  return data.transaction(async (tx) => {
    const rows: { id: string; email: string | null }[] = [];
    for (const group of chunk(leadIds, WRITE_CHUNK)) {
      const found = await tx.leads.findMany({ where: (t) => inArray(t.id, group) });
      for (const row of found) rows.push({ id: row.id, email: row.email });
    }

    // Suppress before deleting: after the delete the addresses are gone, and
    // reading them back is no longer possible from inside this transaction.
    if (suppressAfterwards) {
      await bulkSuppress(
        tx,
        rows.map((row) => row.id),
        "manual",
        "Added when the lead was deleted on request.",
      );
    }

    for (const row of rows) await tx.leads.delete(row.id, "lead.delete");

    return {
      changed: rows.length,
      skipped: leadIds.length - rows.length,
      message: suppressAfterwards
        ? `Deleted ${rows.length.toLocaleString()} ${rows.length === 1 ? "lead" : "leads"} and their messages. The addresses stay on the suppression list so they cannot be re-imported.`
        : `Deleted ${rows.length.toLocaleString()} ${rows.length === 1 ? "lead" : "leads"} and everything attached to them.`,
    };
  });
}

/**
 * Enrols a selection into a campaign.
 *
 * `unique (campaignId, leadId)` is what makes enrolling the same selection
 * twice a no-op rather than a double send later.
 *
 * `nextRunAt` is set to now, which is what makes the enrolment *live*: the next
 * `enrollment.tick` picks it up, and step 0's delay of zero means the first
 * touch goes out on that tick. The campaign's own status still gates it — a
 * `draft` campaign accumulates enrolments and sends nothing until it is
 * activated, because `dueEnrollments` filters campaign status in the join.
 *
 * Leads marked do-not-contact are refused here rather than at send time. §3.2
 * puts the authoritative check immediately before the API call, and this does
 * not replace it — it just stops the operator from building a queue that will
 * silently skip half its members.
 *
 * @param now Passed through so a caller with a fixed clock — the tests — sees
 *   deterministic due times.
 */
export async function bulkEnrol(
  data: ScopedDb,
  leadIds: readonly string[],
  campaignId: string,
  now: Date = new Date(),
): Promise<BulkResult> {
  if (leadIds.length > BULK_ACTION_LIMIT) return tooMany(leadIds.length);
  if (leadIds.length === 0)
    return { changed: 0, skipped: 0, message: "Nothing selected." };

  return data.transaction(async (tx) => {
    const campaign = await tx.campaigns.findById(campaignId);
    if (!campaign) {
      return {
        changed: 0,
        skipped: leadIds.length,
        message: "That campaign no longer exists.",
      };
    }

    // An archived campaign is one the operator has finished with. Enrolling
    // into it would create rows that can never run, since `dueEnrollments`
    // filters on campaign status — a queue that looks alive and is not.
    if (campaign.status === "archived") {
      return {
        changed: 0,
        skipped: leadIds.length,
        message: `${campaign.name} is archived. Restore it before enrolling anyone.`,
      };
    }

    const rows: { id: string; doNotContact: boolean; email: string | null }[] = [];
    for (const group of chunk(leadIds, WRITE_CHUNK)) {
      const found = await tx.leads.findMany({ where: (t) => inArray(t.id, group) });
      for (const row of found) {
        rows.push({ id: row.id, doNotContact: row.doNotContact, email: row.email });
      }
    }

    const eligible = rows.filter((row) => !row.doNotContact && row.email);

    const already = new Set<string>();
    for (const group of chunk(
      eligible.map((row) => row.id),
      WRITE_CHUNK,
    )) {
      const found = await tx.enrollments.findMany({
        where: (t) => and(inArray(t.leadId, group), inArray(t.campaignId, [campaignId])),
      });
      for (const row of found) already.add(row.leadId);
    }

    const additions = eligible.filter((row) => !already.has(row.id));
    for (const group of chunk(additions, WRITE_CHUNK)) {
      await tx.enrollments.insertMany(
        group.map((row) => ({
          campaignId,
          leadId: row.id,
          enrolledAt: now,
          // Due immediately. Step 0's delay is measured from `enrolledAt`, so
          // the tick's first look at this row is also the first step's.
          nextRunAt: now,
        })),
        "enrollment.create",
      );
    }

    await recordActivities(
      tx,
      additions.map((row) => row.id),
      "enrolled",
      () => `Enrolled in ${campaign.name}.`,
      { metadata: { campaignId } },
    );

    const refused = rows.length - eligible.length;
    return {
      changed: additions.length,
      skipped: leadIds.length - additions.length,
      message:
        refused > 0
          ? `Enrolled ${additions.length.toLocaleString()} in ${campaign.name}. ${refused.toLocaleString()} were skipped — no email address, or marked do-not-contact.`
          : `Enrolled ${additions.length.toLocaleString()} ${additions.length === 1 ? "lead" : "leads"} in ${campaign.name}.`,
    };
  });
}
