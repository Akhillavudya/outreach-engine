import type { ScopedDb } from "@/server/db/scoped";

/**
 * The narrative record — `PLAN.md` §4: "`activities` … this is the
 * 'last interaction' timeline; **every state change in the system writes
 * here**."
 *
 * Distinct from `auditLog`, which `scopedDb` writes on its own for every
 * mutation. The two have different readers and must not be merged:
 *
 * - `auditLog` answers "who changed which column, and to what" for an audit.
 *   It is machine-shaped, redacted, and immutable.
 * - `activities` answers "what is going on with this person" for the operator.
 *   It is a sentence in plain language, and it is what §7's timeline renders.
 *
 * A single table would be readable by neither: an audit trail cannot afford
 * prose, and an operator cannot read column deltas.
 */

/**
 * `activities.type` values written so far.
 *
 * A union rather than free text, so the timeline's glyph map is exhaustive and
 * a new event type cannot ship without a decision about how it looks. Phases 5
 * and 6 extend it.
 */
export type ActivityType =
  | "lead_created"
  | "stage_changed"
  | "tag_added"
  | "tag_removed"
  | "owner_changed"
  | "suppressed"
  | "enrolled"
  | "note_changed"
  | "do_not_contact_set";

export interface ActivityInput {
  leadId: string;
  type: ActivityType;
  summary: string;
  /** Defaults to `user`: everything in Phase 3 is something an operator did. */
  actor?: "system" | "user" | "ai";
  metadata?: Record<string, unknown>;
}

/**
 * Appends one timeline entry.
 *
 * Never throws for a missing lead — the foreign key would, and this is called
 * after the write it describes has already succeeded. Callers pass a lead id
 * they have just written to.
 */
export async function recordActivity(
  data: ScopedDb,
  input: ActivityInput,
): Promise<void> {
  await data.activities.insert(
    {
      leadId: input.leadId,
      type: input.type,
      summary: input.summary,
      actor: input.actor ?? "user",
      metadata: input.metadata ?? null,
    },
    `activity.${input.type}`,
  );
}

/**
 * Appends the same kind of entry for many leads at once.
 *
 * A bulk stage change over 500 leads must write 500 timeline rows — otherwise
 * the operator sees the new stage on the grid and no explanation of it on the
 * lead. One statement rather than 500, for the same reason the importer
 * batches.
 *
 * @param summaryFor Called per lead so the sentence can name the lead's own
 *   previous value where that is what makes the entry useful.
 */
export async function recordActivities(
  data: ScopedDb,
  leadIds: readonly string[],
  type: ActivityType,
  summaryFor: (leadId: string) => string,
  options: { actor?: "system" | "user" | "ai"; metadata?: Record<string, unknown> } = {},
): Promise<void> {
  if (leadIds.length === 0) return;

  await data.activities.insertMany(
    leadIds.map((leadId) => ({
      leadId,
      type,
      summary: summaryFor(leadId),
      actor: options.actor ?? "user",
      metadata: options.metadata ?? null,
    })),
    `activity.${type}`,
  );
}
