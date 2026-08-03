import { asc, eq } from "drizzle-orm";

import type { SequenceChannel } from "@/server/db/enums";
import type { ScopedDb } from "@/server/db/scoped";
import type { TenantRow } from "@/server/db/tenancy";

import { validateTemplate } from "./merge";
import { MAX_SEQUENCE_STEPS } from "./schedule";

/**
 * Editing a campaign's sequence — `PLAN.md` §8 Phase 6: "Multi-step sequences
 * with per-step delays and channels."
 *
 * The whole file exists because of one constraint:
 * `uniqueIndex("sequence_steps_campaign_index_key")` on `(campaignId,
 * stepIndex)`. It is not deferrable, and `scopedDb.update` issues one statement
 * per row, so the index is checked at the end of *each* statement. Any
 * row-by-row permutation of indexes collides with itself partway through —
 * swapping steps 0 and 1 writes `0 → 1` while a 1 is still there.
 *
 * So reordering is two-phase inside a transaction: every step moves to a
 * temporary index first, then to its final one. {@link MAX_SEQUENCE_STEPS}
 * bounds a sequence at 12, which is what guarantees the temporary offset can
 * never collide with a real index.
 *
 * **The rejected approach is the dangerous one.** Deleting the steps and
 * reinserting them in the new order is shorter and passes every test — and
 * `messages.stepId` is `on delete set null`, so it silently detaches every
 * message ever sent from the step that sent it. Phase 9's "which sequence step
 * actually produces replies" is the entire point of Phase 9, and it would be
 * destroyed by an operation the operator experiences as dragging a card.
 */

/** Where steps are parked during phase 1 of a reorder. Above any real index. */
const TEMP_INDEX_BASE = 1_000;

export type SequenceStep = TenantRow<"sequenceSteps">;

export interface StepInput {
  channel: SequenceChannel;
  delayDays: number;
  delayHours: number;
  subjectTemplate: string | null;
  bodyTemplate: string | null;
  useAi: boolean;
  aiPromptId: string | null;
}

export type StepResult<T> = { ok: true; data: T } | { ok: false; message: string };

/** The steps of a campaign, in send order. */
export function listSteps(data: ScopedDb, campaignId: string): Promise<SequenceStep[]> {
  return data.sequenceSteps.findMany({
    where: (t) => eq(t.campaignId, campaignId),
    orderBy: (t) => asc(t.stepIndex),
  });
}

/**
 * Checks a step's templates before it can be saved.
 *
 * §3.1's manual channels are checked identically to email: the operator still
 * pastes the body into LinkedIn, and `{{compnay}}` is just as wrong there.
 */
export function validateStep(input: StepInput): StepResult<StepInput> {
  if (input.delayDays < 0 || input.delayHours < 0) {
    return { ok: false, message: "A delay cannot be negative." };
  }

  if (input.useAi && input.channel !== "email") {
    return {
      ok: false,
      message: "AI personalisation writes emails. Write manual-channel steps yourself.",
    };
  }

  for (const [label, template] of [
    ["subject", input.subjectTemplate],
    ["body", input.bodyTemplate],
  ] as const) {
    if (!template) continue;
    const check = validateTemplate(template);
    if (!check.ok) return { ok: false, message: `In the ${label}: ${check.message}` };
  }

  if (!input.useAi && !input.bodyTemplate?.trim()) {
    return {
      ok: false,
      message: "A step needs a body, or AI personalisation turned on to write one.",
    };
  }

  return { ok: true, data: input };
}

/** Appends a step to the end of a campaign's sequence. */
export async function addStep(
  data: ScopedDb,
  campaignId: string,
  input: StepInput,
): Promise<StepResult<SequenceStep>> {
  const valid = validateStep(input);
  if (!valid.ok) return valid;

  return data.transaction(async (tx) => {
    const steps = await listSteps(tx, campaignId);
    if (steps.length >= MAX_SEQUENCE_STEPS) {
      return {
        ok: false as const,
        message: `A sequence tops out at ${MAX_SEQUENCE_STEPS} steps. Past that it is a newsletter, not outreach.`,
      };
    }

    const step = await tx.sequenceSteps.insert(
      { campaignId, stepIndex: steps.length, ...input },
      "sequence_step.create",
    );

    return { ok: true as const, data: step };
  });
}

export async function updateStep(
  data: ScopedDb,
  stepId: string,
  input: StepInput,
): Promise<StepResult<SequenceStep>> {
  const valid = validateStep(input);
  if (!valid.ok) return valid;

  const updated = await data.sequenceSteps.update(stepId, input, "sequence_step.update");
  if (!updated) return { ok: false, message: "That step no longer exists." };

  return { ok: true, data: updated };
}

/**
 * Removes a step, and closes the gap it leaves.
 *
 * Refused once the step has sent anything: `messages.stepId` is the only link
 * between a message and the words that produced it, and deleting the step
 * nulls it. The operator's real intent — "stop using this step" — is served by
 * editing it or pausing the campaign, neither of which destroys history.
 */
export async function deleteStep(
  data: ScopedDb,
  stepId: string,
): Promise<StepResult<{ removed: string }>> {
  return data.transaction(async (tx) => {
    const step = await tx.sequenceSteps.findById(stepId);
    if (!step) return { ok: false as const, message: "That step no longer exists." };

    const used = await tx.messages.count((t) => eq(t.stepId, stepId));
    if (used > 0) {
      return {
        ok: false as const,
        message: `This step has already produced ${used} ${used === 1 ? "message" : "messages"}. Deleting it would detach ${used === 1 ? "it" : "them"} from the step that sent ${used === 1 ? "it" : "them"}, so the campaign report would no longer add up. Edit the step instead.`,
      };
    }

    await tx.sequenceSteps.delete(stepId, "sequence_step.delete");

    const remaining = await listSteps(tx, step.campaignId);
    await applyOrder(
      tx,
      remaining.map((row) => row.id),
    );

    return { ok: true as const, data: { removed: stepId } };
  });
}

/**
 * Rewrites the sequence order.
 *
 * @param orderedIds Every step of the campaign, in the order wanted. A partial
 *   list is refused rather than half-applied — a reorder that silently dropped
 *   a step would leave the sequence shorter than the operator sees.
 */
export async function reorderSteps(
  data: ScopedDb,
  campaignId: string,
  orderedIds: readonly string[],
): Promise<StepResult<SequenceStep[]>> {
  return data.transaction(async (tx) => {
    const steps = await listSteps(tx, campaignId);
    const known = new Set(steps.map((step) => step.id));

    const complete =
      orderedIds.length === steps.length &&
      new Set(orderedIds).size === orderedIds.length &&
      orderedIds.every((id) => known.has(id));

    if (!complete) {
      return {
        ok: false as const,
        message: "That order does not list every step of this campaign exactly once.",
      };
    }

    await applyOrder(tx, orderedIds);
    return { ok: true as const, data: await listSteps(tx, campaignId) };
  });
}

/**
 * The two-phase write. Must run inside a transaction.
 *
 * Phase 1 parks every step above the real range so no final index is occupied;
 * phase 2 writes the final indexes into the space that leaves. Both phases are
 * unconditional — skipping steps whose index "did not change" reintroduces
 * exactly the collision this avoids, because a step that stays put is still in
 * the way of the one moving into its slot.
 */
async function applyOrder(tx: ScopedDb, orderedIds: readonly string[]): Promise<void> {
  for (const [position, id] of orderedIds.entries()) {
    await tx.sequenceSteps.update(
      id,
      { stepIndex: TEMP_INDEX_BASE + position },
      "sequence_step.reorder",
    );
  }

  for (const [position, id] of orderedIds.entries()) {
    await tx.sequenceSteps.update(id, { stepIndex: position }, "sequence_step.reorder");
  }
}
