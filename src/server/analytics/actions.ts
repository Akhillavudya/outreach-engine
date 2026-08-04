"use server";

import { revalidatePath } from "next/cache";

import { requireSession } from "@/server/auth";
import { enqueueMetricsRollup } from "@/server/jobs/queue";

/**
 * The `/analytics` page's one entry point — `PLAN.md` §8 Phase 9.
 *
 * Same shape as the other action modules: authenticate, delegate, return a
 * sentence rather than throw.
 */

export type ActionResult = { ok: true; message: string } | { ok: false; error: string };

const ANALYTICS_PATH = "/analytics";

/**
 * Rebuilds the analytics view now.
 *
 * The numbers come from a materialised view that a cron rebuilds every fifteen
 * minutes (`DECISIONS.md` D44), and the page says how old they are. This is the
 * button beside that timestamp, for the operator who has just marked a reply as
 * positive and wants to see it counted rather than wait.
 *
 * It **enqueues**, it does not refresh: §2 forbids doing job work in a request,
 * and a rebuild over a hundred thousand messages is exactly the kind of slow,
 * fallible operation that rule exists for. So the answer is "asked for", not
 * "done", and the page says so.
 *
 * Authenticated but not workspace-scoped, and it cannot be: one view serves
 * every tenant, so there is no per-workspace slice to rebuild. It exposes
 * nothing — the caller learns only that a job was queued, which they already
 * knew because they pressed the button.
 */
export async function refreshAnalyticsAction(): Promise<ActionResult> {
  await requireSession();

  try {
    const jobId = await enqueueMetricsRollup();

    // `null` means pg-boss deduplicated against a rebuild that is already
    // queued. Not a failure, and reporting it as one would send the operator
    // looking for a problem that does not exist.
    revalidatePath(ANALYTICS_PATH);
    return {
      ok: true,
      message:
        jobId === null
          ? "A refresh is already running. The numbers will update shortly."
          : "Refreshing. The numbers will update in a few seconds.",
    };
  } catch {
    return {
      ok: false,
      error:
        "Could not reach the job queue, so the numbers were not refreshed. They are still correct as of the time shown.",
    };
  }
}
