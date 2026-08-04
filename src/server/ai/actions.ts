"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { editDistance } from "@/lib/diff";
import { requireSession } from "@/server/auth";
import { scopedDb } from "@/server/db/scoped";

import { generateForLead, GenerationError } from "./personalise";
import { createVersion, OUTREACH_PROMPT, promoteVersion, PromptError } from "./prompts";
import type { GenerationOutput } from "./output";

/**
 * The UI's entry points into Phase 4.
 *
 * Thin by design: each one authenticates, scopes, validates, and delegates to
 * `personalise.ts` or `prompts.ts`. Nothing here knows how a prompt is rendered
 * or how the gate is computed, because Phase 5's worker will call those same
 * functions without going through any of this.
 *
 * TODO(phase-5): `message.render` calls `generateForLead` directly from the
 * worker. These actions stay as the manual path.
 */

export type ActionResult<T> = ({ ok: true } & T) | { ok: false; error: string };

/** Maps a thrown error to a sentence the operator can act on — §7. */
function explain(cause: unknown): string {
  if (cause instanceof GenerationError) return cause.message;
  if (cause instanceof PromptError) return cause.message;
  if (cause instanceof Error && cause.name === "LlmError") return cause.message;
  if (cause instanceof Error && cause.name === "HttpError") {
    return `The model provider could not be reached: ${cause.message}`;
  }
  return "The draft could not be written. Try again, and check the AI provider settings if it keeps failing.";
}

const generateSchema = z.object({
  leadId: z.uuid(),
  promptId: z.uuid().optional(),
  force: z.boolean().optional(),
});

export async function generateDraftAction(input: z.infer<typeof generateSchema>): Promise<
  ActionResult<{
    status: "generated" | "blocked";
    generationId?: string;
    missingContext: string[];
  }>
> {
  const parsed = generateSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };

  const session = await requireSession();
  const data = scopedDb(session.workspaceId, { userId: session.userId });

  try {
    const result = await generateForLead(data, parsed.data.leadId, {
      ...(parsed.data.promptId ? { promptId: parsed.data.promptId } : {}),
      ...(parsed.data.force ? { force: true } : {}),
    });

    revalidatePath("/drafts");
    revalidatePath("/leads");

    return result.kind === "generated"
      ? {
          ok: true,
          status: "generated",
          generationId: result.generationId,
          missingContext: [],
        }
      : { ok: true, status: "blocked", missingContext: result.missingContext };
  } catch (cause) {
    return { ok: false, error: explain(cause) };
  }
}

const bulkSchema = z.object({
  leadIds: z.array(z.uuid()).min(1).max(200),
});

export interface BulkGenerateSummary {
  generated: number;
  blocked: number;
  failed: number;
  /** Lead ids that need context pasted before they can be written. */
  blockedLeadIds: string[];
  firstError: string | null;
}

/**
 * Generates for many leads, one at a time.
 *
 * Sequential rather than `Promise.all`: the free-tier provider rate-limits per
 * minute (`docs/FREE_TIER.md`), and a burst of 200 concurrent calls would spend
 * the quota on 429s. This is also why the cap is 200 — §10's target is a
 * Monday morning of "200 prospects", not an unbounded queue.
 *
 * TODO(phase-5): once pg-boss exists this becomes a fan-out of `message.render`
 * jobs with real retry and backoff, and the action just enqueues.
 */
export async function generateDraftsAction(
  input: z.infer<typeof bulkSchema>,
): Promise<ActionResult<{ summary: BulkGenerateSummary }>> {
  const parsed = bulkSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Select between 1 and 200 leads." };

  const session = await requireSession();
  const data = scopedDb(session.workspaceId, { userId: session.userId });

  const summary: BulkGenerateSummary = {
    generated: 0,
    blocked: 0,
    failed: 0,
    blockedLeadIds: [],
    firstError: null,
  };

  for (const leadId of parsed.data.leadIds) {
    try {
      const result = await generateForLead(data, leadId);
      if (result.kind === "generated") {
        summary.generated += 1;
      } else {
        summary.blocked += 1;
        summary.blockedLeadIds.push(leadId);
      }
    } catch (cause) {
      // One lead's failure must not abandon the other 199. The operator gets a
      // count and the first reason, which is enough to tell "the provider is
      // down" from "one row is odd".
      summary.failed += 1;
      summary.firstError ??= explain(cause);
    }
  }

  revalidatePath("/drafts");
  revalidatePath("/leads");
  return { ok: true, summary };
}

const reviewSchema = z.object({
  generationId: z.uuid(),
  subject: z.string().min(1).max(300),
  body: z.string().min(1).max(20_000),
});

/**
 * Records the operator's verdict on a draft.
 *
 * §6: "Track whether the operator edited the output and by how much — edit
 * distance over time is the signal for whether the prompt needs a new version."
 * The distance is computed here rather than trusted from the client, because
 * the client could be wrong and this number drives a decision about prompt
 * quality.
 */
export async function acceptDraftAction(
  input: z.infer<typeof reviewSchema>,
): Promise<ActionResult<{ edited: boolean; editDistance: number }>> {
  const parsed = reviewSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "The draft cannot be empty." };

  const session = await requireSession();
  const data = scopedDb(session.workspaceId, { userId: session.userId });

  const row = await data.aiGenerations.findById(parsed.data.generationId);
  if (!row) return { ok: false, error: "That draft no longer exists." };

  const original = row.output as Partial<GenerationOutput> | null;
  const originalSubject = original?.subject ?? "";
  const originalBody = original?.body ?? "";

  const distance =
    editDistance(originalSubject, parsed.data.subject) +
    editDistance(originalBody, parsed.data.body);
  const edited = distance > 0;

  await data.aiGenerations.update(
    parsed.data.generationId,
    {
      accepted: true,
      edited,
      editDistance: distance,
      output: {
        ...(typeof row.output === "object" && row.output !== null ? row.output : {}),
        // The approved text is kept beside the generated text, never over it.
        // Overwriting would make edit distance unrecomputable and would erase
        // the evidence of what the prompt actually produced.
        approvedSubject: parsed.data.subject,
        approvedBody: parsed.data.body,
      },
    },
    "ai_generation.accept",
  );

  if (row.leadId) {
    await data.activities.insert(
      {
        leadId: row.leadId,
        actor: "user",
        type: "draft_approved",
        summary: edited
          ? `Draft approved with edits (${distance} characters changed)`
          : "Draft approved unchanged",
        metadata: { generationId: row.id, editDistance: distance },
      },
      "ai_generation.accept",
    );
  }

  revalidatePath("/drafts");
  return { ok: true, edited, editDistance: distance };
}

const rejectSchema = z.object({ generationId: z.uuid() });

export async function rejectDraftAction(
  input: z.infer<typeof rejectSchema>,
): Promise<ActionResult<{ rejected: true }>> {
  const parsed = rejectSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };

  const session = await requireSession();
  const data = scopedDb(session.workspaceId, { userId: session.userId });

  const updated = await data.aiGenerations.update(
    parsed.data.generationId,
    { accepted: false },
    "ai_generation.reject",
  );
  if (!updated) return { ok: false, error: "That draft no longer exists." };

  revalidatePath("/drafts");
  return { ok: true, rejected: true };
}

const contextSchema = z.object({
  leadId: z.uuid(),
  notes: z.string().min(1).max(5_000),
  regenerate: z.boolean().optional(),
});

/**
 * The other half of the gate: what the operator does when it closes.
 *
 * §6 calls the notes field "the human-in-the-loop boundary" — the operator
 * reads the profile themselves and pastes what matters. Appending rather than
 * replacing, because a lead may already carry notes from the import and losing
 * them to a regenerate would be a nasty surprise.
 */
export async function addContextAction(
  input: z.infer<typeof contextSchema>,
): Promise<
  ActionResult<{ status: "generated" | "blocked" | "saved"; missingContext: string[] }>
> {
  const parsed = contextSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Write something first." };

  const session = await requireSession();
  const data = scopedDb(session.workspaceId, { userId: session.userId });

  const lead = await data.leads.findById(parsed.data.leadId);
  if (!lead) return { ok: false, error: "That lead no longer exists." };

  const notes = lead.notes?.trim()
    ? `${lead.notes.trim()}\n\n${parsed.data.notes.trim()}`
    : parsed.data.notes.trim();

  await data.leads.update(parsed.data.leadId, { notes }, "lead.add_context");

  await data.activities.insert(
    {
      leadId: parsed.data.leadId,
      actor: "user",
      type: "context_added",
      summary: "Research added by hand",
    },
    "lead.add_context",
  );

  if (!parsed.data.regenerate) {
    revalidatePath("/drafts");
    return { ok: true, status: "saved", missingContext: [] };
  }

  try {
    const result = await generateForLead(data, parsed.data.leadId);
    revalidatePath("/drafts");
    revalidatePath("/leads");
    return result.kind === "generated"
      ? { ok: true, status: "generated", missingContext: [] }
      : { ok: true, status: "blocked", missingContext: result.missingContext };
  } catch (cause) {
    return { ok: false, error: explain(cause) };
  }
}

/* -------------------------------------------------------------------------
 * Playground
 * ---------------------------------------------------------------------- */

const draftVersionSchema = z.object({
  systemPrompt: z.string().min(1).max(50_000),
  userTemplate: z.string().min(1).max(20_000),
  variables: z.array(
    z.object({ name: z.string().min(1), description: z.string().optional() }),
  ),
});

export async function createPromptVersionAction(
  input: z.infer<typeof draftVersionSchema>,
): Promise<ActionResult<{ promptId: string; version: number }>> {
  const parsed = draftVersionSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "The prompt cannot be empty." };

  const session = await requireSession();
  const data = scopedDb(session.workspaceId, { userId: session.userId });

  try {
    const created = await createVersion(data, OUTREACH_PROMPT, parsed.data);
    revalidatePath("/ai/playground");
    return { ok: true, promptId: created.id, version: created.version };
  } catch (cause) {
    return { ok: false, error: explain(cause) };
  }
}

const promoteSchema = z.object({ promptId: z.uuid() });

export async function promotePromptAction(
  input: z.infer<typeof promoteSchema>,
): Promise<ActionResult<{ version: number }>> {
  const parsed = promoteSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };

  const session = await requireSession();
  const data = scopedDb(session.workspaceId, { userId: session.userId });

  try {
    const promoted = await promoteVersion(data, parsed.data.promptId);
    revalidatePath("/ai/playground");
    revalidatePath("/ai/costs");
    return { ok: true, version: promoted.version };
  } catch (cause) {
    return { ok: false, error: explain(cause) };
  }
}

const runSchema = z.object({
  leadId: z.uuid(),
  promptId: z.uuid(),
});

export interface PlaygroundRun {
  subject: string;
  body: string;
  personalisationHook: string;
  confidence: string;
  gateTier: string;
  modelConfidence: string;
  missingContext: string[];
  inputTokens: number;
  outputTokens: number;
  costUsd: string;
  latencyMs: number;
  repaired: boolean;
}

/**
 * Runs one prompt version against one real lead — §6's playground.
 *
 * `force` is set: comparing two versions on a lead the gate would reject is a
 * legitimate experiment, and the result is labelled with its `gateTier` so the
 * operator can see the email would not have been sendable.
 */
export async function runPlaygroundAction(
  input: z.infer<typeof runSchema>,
): Promise<ActionResult<{ run: PlaygroundRun }>> {
  const parsed = runSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Pick a lead and a version." };

  const session = await requireSession();
  const data = scopedDb(session.workspaceId, { userId: session.userId });

  try {
    const result = await generateForLead(data, parsed.data.leadId, {
      promptId: parsed.data.promptId,
      force: true,
    });

    if (result.kind !== "generated") {
      return { ok: false, error: "The gate blocked this lead before the model ran." };
    }

    return {
      ok: true,
      run: {
        subject: result.output.subject,
        body: result.output.body,
        personalisationHook: result.output.personalisationHook,
        confidence: result.confidence,
        gateTier: result.gateTier,
        modelConfidence: result.modelConfidence,
        missingContext: result.output.missingContext,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        costUsd: result.usage.costUsd,
        latencyMs: result.usage.latencyMs,
        repaired: result.repaired,
      },
    };
  } catch (cause) {
    return { ok: false, error: explain(cause) };
  }
}
