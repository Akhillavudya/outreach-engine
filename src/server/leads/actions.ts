"use server";

import { revalidatePath } from "next/cache";

import { requireSession } from "@/server/auth";
import { scopedDb } from "@/server/db/scoped";

import { ingestBatch } from "./ingest";
import { manualLeadSchema, manualSource, manualToRawLead } from "./sources/manual";
import { createDnsVerifier } from "./verification/dns";
import { normaliseRawLead } from "./validate";
import type { ManualLeadInput } from "./sources/manual";

/**
 * Single-lead capture — §3.1's `manual` adapter, wired to a form.
 *
 * Runs through exactly the same pipeline as a CSV row: normalise, suppression,
 * dedupe, company resolution, verification, insert. A second, simpler write
 * path for "just one lead" is how a system ends up with leads that skipped the
 * suppression check.
 */

export type CreateLeadResult =
  { ok: true; leadId: string } | { ok: false; error: string; field?: string };

export async function createLeadAction(
  input: ManualLeadInput,
): Promise<CreateLeadResult> {
  const parsed = manualLeadSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      error: issue?.message ?? "Check the form and try again.",
      ...(issue?.path[0] ? { field: String(issue.path[0]) } : {}),
    };
  }

  const validated = normaliseRawLead(manualToRawLead(parsed.data));
  if (!validated.ok) {
    const first = validated.issues.find((issue) => issue.severity === "error");
    return {
      ok: false,
      error: first?.message ?? "The lead could not be saved.",
      ...(first?.field ? { field: first.field } : {}),
    };
  }

  const session = await requireSession();
  const data = scopedDb(session.workspaceId, { userId: session.userId });

  const [outcome] = await ingestBatch(data, [validated.lead], {
    source: "manual",
    consentBasis: manualSource.consentBasis,
    verifier: createDnsVerifier(),
    ownerId: session.userId,
  });

  if (!outcome) return { ok: false, error: "The lead could not be saved." };

  switch (outcome.kind) {
    case "created":
      revalidatePath("/leads");
      return { ok: true, leadId: outcome.leadId };
    case "duplicate":
      return {
        ok: false,
        error:
          outcome.on === "linkedin"
            ? "You already have a lead with that LinkedIn URL."
            : "You already have a lead with that email address.",
        field: outcome.on === "linkedin" ? "linkedinUrl" : "email",
      };
    case "suppressed":
      // §3.2. Saying so plainly is better than a generic refusal — the operator
      // needs to know the system is protecting them, not that it is broken.
      return {
        ok: false,
        error:
          "That address is on your suppression list — they unsubscribed, bounced, or were blocked — so it was not added.",
        field: "email",
      };
    case "failed":
      return {
        ok: false,
        error: outcome.issues[0]?.message ?? "The lead could not be saved.",
      };
  }
}
