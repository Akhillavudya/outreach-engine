"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { requireSession } from "@/server/auth";
import { cancelPendingBatchRuns } from "@/server/db/queries/instagram";
import { scopedDb, type ScopedDb } from "@/server/db/scoped";
import {
  enqueueInstagramBatchTick,
  enqueueInstagramScrape,
  enqueueInstagramWebcheck,
} from "@/server/jobs/queue";

import { MAX_BATCH_RUNS, planRuns } from "./batch";
import { draftForProspect, DraftError } from "./draft";
import { findLocalities, LocalityLookupError, type Locality } from "./localities";
import {
  activeBatch,
  activeRun,
  createBatch,
  FINISHED_BATCH_STATUSES,
  FINISHED_STATUSES,
  INSTAGRAM_STATUSES,
  RESUMABLE_BATCH_STATUSES,
  type InstagramStatus,
} from "./repository";
import { engineSchema, MAX_PAGES, queryStyleSchema, searchParamsSchema } from "./search";

/**
 * The Instagram DM page's write path.
 *
 * Nothing here sends anything, and nothing here *can* — Instagram exposes no
 * API for messaging an account you have no thread with. Every action below
 * records something the operator did by hand in Instagram, which is the same
 * arrangement the Lead Generator's `cockpit/outreach.py` has with WhatsApp and
 * for the same reason: the application is the record, the human is the sender.
 *
 * Consequently `markSent` is not "send" with a different name. It is the
 * operator asserting that a message left their account, and it stores the text
 * they actually pasted rather than the draft the model proposed, because those
 * differ often enough that recording the wrong one would make the history
 * useless.
 */

const idSchema = z.uuid("That is not a valid prospect id.");

/**
 * Starts a prospect search.
 *
 * The action does not scrape. It writes a run row, hands the id to the worker
 * and returns — §2's rule that job execution belongs in the worker, which here
 * is not a style preference but a hard constraint: this code runs in a Vercel
 * function, and the search needs a Chromium that a Vercel function cannot have.
 *
 * The worker picks it up on its next poll, usually within two seconds. If the
 * worker is not running the row simply stays `queued`, which the page reports
 * — a queued job is a job waiting, not a job lost, and it will run when the
 * worker starts.
 */
export async function startScrapeAction(
  input: z.input<typeof searchParamsSchema>,
): Promise<ActionResult<{ runId: string }>> {
  const parsed = searchParamsSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, error: issue?.message ?? "Check the search settings." };
  }

  const data = await openScope();

  // One at a time. The worker's own concurrency of 1 would serialise them
  // anyway, but a queue of runs the operator did not realise they had started
  // is a worse way to find that out than a message saying so.
  const running = await activeRun(data);
  if (running) {
    return {
      ok: false,
      error: `A search for “${running.category} ${running.place}” is already ${running.status}. Wait for it to finish.`,
    };
  }

  const params = parsed.data;
  const run = await data.instagramScrapeRuns.insert(
    {
      category: params.category,
      place: params.place,
      engine: params.engine,
      style: params.style,
      region: params.region,
      pages: params.pages,
    },
    "instagramScrapeRun.create",
  );

  try {
    await enqueueInstagramScrape({ workspaceId: data.workspaceId, runId: run.id });
  } catch (cause) {
    // The row exists and the job does not, so nothing would ever move it. Mark
    // it failed here rather than leaving a run that is permanently "queued"
    // for a job that was never created.
    await data.instagramScrapeRuns.update(
      run.id,
      {
        status: "failed",
        error:
          "Could not reach the job queue. The database may be asleep — try again in a moment.",
        finishedAt: new Date(),
      },
      "instagramScrapeRun.failed",
    );
    refresh();
    return {
      ok: false,
      error:
        cause instanceof Error && cause.message
          ? `Could not queue the search: ${cause.message}`
          : "Could not queue the search.",
    };
  }

  refresh();
  return { ok: true, runId: run.id };
}

/* -------------------------------------------------------------------------
 * Batches
 * ---------------------------------------------------------------------- */

const citySchema = z.string().trim().min(2, "Type a city.").max(120);

/**
 * Looks up the named parts of a city.
 *
 * Runs in the request rather than on the worker, unlike everything else that
 * touches the network here: it is two OpenStreetMap calls the operator is
 * actively waiting on, they take a couple of seconds, and the result is a list
 * of tickboxes rather than anything worth storing.
 */
export async function findLocalitiesAction(
  city: string,
): Promise<ActionResult<{ localities: Locality[] }>> {
  const parsed = citySchema.safeParse(city);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Type a city." };
  }

  await requireSession();

  try {
    return { ok: true, localities: await findLocalities(parsed.data) };
  } catch (cause) {
    if (cause instanceof LocalityLookupError) return { ok: false, error: cause.message };
    return {
      ok: false,
      error:
        "OpenStreetMap did not answer. It is a free shared service and is sometimes busy — try again in a minute, or type the localities yourself.",
    };
  }
}

const startBatchSchema = z.object({
  city: citySchema,
  categoryIds: z.array(z.string().trim().min(1)).min(1, "Pick at least one category."),
  localities: z.array(z.string().trim().min(1)).max(300),
  engine: engineSchema.default("ddg"),
  style: queryStyleSchema.default("natural"),
  pages: z.number().int().positive().max(MAX_PAGES).default(2),
  region: z.string().trim().length(2).toLowerCase().default("us"),
});

/**
 * Plans an overnight sweep and starts it.
 *
 * Writes the whole plan up front — see {@link createBatch} — then hands the
 * first search to the tick. Nothing scrapes here: the same Vercel-has-no-browser
 * constraint that shapes {@link startScrapeAction} applies, only more so.
 */
export async function startBatchAction(
  input: z.input<typeof startBatchSchema>,
): Promise<ActionResult<{ batchId: string; runs: number }>> {
  const parsed = startBatchSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, error: issue?.message ?? "Check the search settings." };
  }

  const data = await openScope();

  // One batch at a time, for the same reason as one run at a time and more
  // sharply: two batches would interleave at the queue and halve the pacing gap
  // that keeps either of them from being challenged.
  const running = await activeBatch(data);
  if (running) {
    return {
      ok: false,
      error: `A sweep of ${running.city} is already ${running.status}. Stop it before starting another.`,
    };
  }

  const params = parsed.data;
  const plan = planRuns({
    city: params.city,
    categoryIds: params.categoryIds,
    localities: params.localities,
  });

  if (plan.length === 0) {
    return { ok: false, error: "That selection produced no searches. Pick a category." };
  }
  if (plan.length > MAX_BATCH_RUNS) {
    return {
      ok: false,
      error: `That is ${plan.length.toLocaleString()} searches, and one sweep is capped at ${MAX_BATCH_RUNS.toLocaleString()}. Choose fewer categories or fewer localities and run the rest afterwards.`,
    };
  }

  const batch = await createBatch(
    data,
    {
      city: params.city,
      categoryIds: params.categoryIds,
      localities: params.localities,
      engine: params.engine,
      style: params.style,
      region: params.region,
      pages: params.pages,
    },
    plan,
  );

  try {
    await enqueueInstagramBatchTick({ batchId: batch.id });
  } catch {
    // The plan is on disk and the cron sweeps every minute, so this is a slow
    // start rather than a failure — and saying so is better than an error next
    // to a batch that is about to work.
    return { ok: true, batchId: batch.id, runs: plan.length };
  }

  refresh();
  return { ok: true, batchId: batch.id, runs: plan.length };
}

const batchActionSchema = z.object({
  batchId: z.uuid("That is not a valid batch id."),
  action: z.enum(["pause", "resume", "stop"]),
});

/**
 * Pause, resume or stop a running sweep.
 *
 * The three are one action because they are one decision made three ways, and
 * because the guard they share is the interesting part: none of them can cancel
 * a search that is already in flight. A browser is mid-page-load on the
 * operator's machine and there is no handle on it from here — so pausing stops
 * the *next* search, and the current one finishes and is recorded. That is why
 * `recordBatchRunFinished` refuses to move a held batch back to `running`.
 */
export async function controlBatchAction(
  input: z.input<typeof batchActionSchema>,
): Promise<ActionResult> {
  const parsed = batchActionSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Bad request." };
  }

  const data = await openScope();
  const batch = await data.instagramScrapeBatches.findById(parsed.data.batchId);
  if (!batch) return { ok: false, error: "That sweep no longer exists." };

  if (FINISHED_BATCH_STATUSES.includes(batch.status)) {
    return { ok: false, error: `That sweep is already ${batch.status}.` };
  }

  switch (parsed.data.action) {
    case "pause": {
      await data.instagramScrapeBatches.update(
        batch.id,
        { status: "paused", note: null },
        "instagramScrapeBatch.pause",
      );
      break;
    }

    case "resume": {
      if (!RESUMABLE_BATCH_STATUSES.includes(batch.status)) {
        return { ok: false, error: "That sweep is already running." };
      }
      await data.instagramScrapeBatches.update(
        batch.id,
        {
          status: "running",
          note: null,
          // Cleared so a batch resumed after a block does not trip its own
          // circuit breaker on the first challenge of the new session.
          consecutiveBlocks: 0,
          // Cleared so the first search starts now rather than after a gap
          // measured from whenever the batch stopped, possibly yesterday.
          lastRunAt: null,
        },
        "instagramScrapeBatch.resume",
      );
      await enqueueInstagramBatchTick({ batchId: batch.id }).catch(() => null);
      break;
    }

    case "stop": {
      await data.instagramScrapeBatches.update(
        batch.id,
        { status: "stopped", finishedAt: new Date(), note: null },
        "instagramScrapeBatch.stop",
      );
      // The unrun searches are cancelled rather than deleted. They are the
      // record of what this sweep was going to do, which is the only way to
      // answer "did we ever look for pest control in Reseda?" later.
      await cancelPendingBatchRuns(data.workspaceId, batch.id);
      break;
    }
  }

  refresh();
  return { ok: true };
}

/**
 * `object` rather than `Record<string, never>` as the default: intersecting
 * `{ ok: true }` with an index signature of `never` makes `ok` itself
 * unassignable, so the no-payload case would not type-check.
 */
export type ActionResult<T = object> = ({ ok: true } & T) | { ok: false; error: string };

async function openScope(): Promise<ScopedDb> {
  const session = await requireSession();
  return scopedDb(session.workspaceId, { userId: session.userId });
}

/** Every mutation lands on the same page, so they all revalidate the same path. */
function refresh(): void {
  revalidatePath("/instagram");
}

export async function draftDmAction(
  prospectId: string,
): Promise<ActionResult<{ body: string; warnings: string[] }>> {
  const parsed = idSchema.safeParse(prospectId);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Bad id." };

  const data = await openScope();

  try {
    const result = await draftForProspect(data, parsed.data);
    refresh();
    return { ok: true, body: result.body, warnings: result.warnings };
  } catch (cause) {
    if (cause instanceof DraftError) return { ok: false, error: cause.message };
    // A missing prompt row is the one failure an operator can fix themselves,
    // and `PromptError`'s own message already names the prompt — so it is
    // passed through rather than flattened into "something went wrong".
    if (cause instanceof Error && cause.name === "PromptError") {
      return {
        ok: false,
        error: `${cause.message} Run \`npm run db:seed-prompts\` to install it.`,
      };
    }
    throw cause;
  }
}

const markSentSchema = z.object({
  prospectId: idSchema,
  /** What was actually pasted into Instagram. */
  body: z.string().trim().min(1, "Nothing to record — the message is empty."),
});

export async function markSentAction(
  input: z.input<typeof markSentSchema>,
): Promise<ActionResult> {
  const parsed = markSentSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the message." };
  }

  const data = await openScope();
  const prospect = await data.instagramProspects.findById(parsed.data.prospectId);
  if (!prospect) return { ok: false, error: "That prospect no longer exists." };

  // The one guard that matters. `won` and `dnc` are the two statuses that mean
  // "never message this account again", and recording a send against one of
  // them would be the system helping you do the thing the status exists to
  // prevent.
  if (FINISHED_STATUSES.includes(prospect.status)) {
    return {
      ok: false,
      error: `This account is marked ${prospect.status}. Messaging it again is what that status exists to prevent.`,
    };
  }

  await data.instagramProspects.update(
    parsed.data.prospectId,
    {
      status: "sent",
      sentBody: parsed.data.body,
      sentAt: new Date(),
      // The draft is consumed. Leaving it would let the same message be copied
      // a second time from a row that already says it was sent.
      draftBody: null,
      draftModel: null,
      draftedAt: null,
    },
    "instagramProspect.sent",
  );

  refresh();
  return { ok: true };
}

const statusSchema = z.object({
  prospectId: idSchema,
  status: z.enum(INSTAGRAM_STATUSES),
});

/**
 * Moves a prospect to any status by hand.
 *
 * Covers "they replied", "they're a client now", "never contact these people"
 * and "not today" with one action, because on this channel every one of those
 * is the operator reporting something that happened in Instagram, not the
 * application observing it.
 */
export async function setStatusAction(
  input: z.input<typeof statusSchema>,
): Promise<ActionResult> {
  const parsed = statusSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Unknown status." };
  }

  const data = await openScope();
  const prospect = await data.instagramProspects.findById(parsed.data.prospectId);
  if (!prospect) return { ok: false, error: "That prospect no longer exists." };

  const status: InstagramStatus = parsed.data.status;

  await data.instagramProspects.update(
    parsed.data.prospectId,
    {
      status,
      // A prospect being closed out keeps no pending draft: the next thing
      // anyone would do with it is copy a message they must not send.
      ...(FINISHED_STATUSES.includes(status)
        ? { draftBody: null, draftModel: null, draftedAt: null }
        : {}),
    },
    `instagramProspect.${status}`,
  );

  refresh();
  return { ok: true };
}

const archiveSchema = z.object({
  prospectId: idSchema,
  /** `false` puts it back on the board. */
  archived: z.boolean(),
});

/**
 * Sets a prospect aside, or brings it back.
 *
 * Not a status, and the distinction is the reason this is its own action.
 * `skipped` is a judgement about the *prospect* — not worth messaging.
 * Archiving is a judgement about the *list* — not this week. An operator working
 * through two hundred gyms needs to clear the ones they have dealt with out of
 * their eyeline without asserting anything about them, and every row they hide
 * has to be recoverable, which is what "show archived" is for.
 */
export async function setArchivedAction(
  input: z.input<typeof archiveSchema>,
): Promise<ActionResult> {
  const parsed = archiveSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Bad request." };
  }

  const data = await openScope();
  const updated = await data.instagramProspects.update(
    parsed.data.prospectId,
    { archivedAt: parsed.data.archived ? new Date() : null },
    parsed.data.archived ? "instagramProspect.archive" : "instagramProspect.unarchive",
  );
  if (!updated) return { ok: false, error: "That prospect no longer exists." };

  refresh();
  return { ok: true };
}

/**
 * Removes a prospect for good.
 *
 * Kept separate from archiving and rendered separately, because it is the one
 * action on this page that destroys work. The guard is deliberate and mirrors
 * `markSent`'s: a prospect that has been messaged is a record of an outreach
 * that happened, and deleting it would leave the operator able to message the
 * same business again with no trace of the first attempt. Those must be archived
 * instead, and the error says so rather than failing silently.
 *
 * The row still leaves a trail: `scopedDb.delete` writes the whole row to
 * `auditLog` before removing it, in the same transaction.
 */
export async function deleteProspectAction(
  prospectId: string,
): Promise<ActionResult> {
  const parsed = idSchema.safeParse(prospectId);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Bad id." };
  }

  const data = await openScope();
  const prospect = await data.instagramProspects.findById(parsed.data);
  if (!prospect) return { ok: false, error: "That prospect no longer exists." };

  if (prospect.sentAt !== null) {
    return {
      ok: false,
      error:
        "This account has already been messaged, so deleting it would lose the record of that. Archive it instead.",
    };
  }

  const removed = await data.instagramProspects.delete(
    parsed.data,
    "instagramProspect.delete",
  );
  if (!removed) return { ok: false, error: "That prospect no longer exists." };

  refresh();
  return { ok: true };
}

/**
 * Asks the worker to fill in the web column now.
 *
 * The cron covers this within ten minutes anyway, so this exists for the moment
 * right after a scrape when the operator is looking at a column of dashes. It
 * enqueues and returns — the probing itself needs to make hundreds of requests
 * to hundreds of unrelated hosts, which is not something a Server Action's
 * execution budget can hold.
 */
export async function checkWebsitesAction(): Promise<ActionResult> {
  await openScope();

  try {
    await enqueueInstagramWebcheck({ limit: 200 });
  } catch (cause) {
    return {
      ok: false,
      error:
        cause instanceof Error && cause.message
          ? `Could not queue the check: ${cause.message}`
          : "Could not queue the check.",
    };
  }

  refresh();
  return { ok: true };
}

const notesSchema = z.object({
  prospectId: idSchema,
  notes: z.string().trim().max(4_000).nullable(),
});

/**
 * Free-text notes.
 *
 * Load-bearing rather than decorative: Google's snippet frequently truncates a
 * bio, and pasting the full one from the profile is the cheapest way to turn a
 * thin prospect into one worth drafting for. {@link draftForProspect} passes
 * this straight to the model.
 */
export async function setNotesAction(
  input: z.input<typeof notesSchema>,
): Promise<ActionResult> {
  const parsed = notesSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Notes are too long." };
  }

  const data = await openScope();
  const updated = await data.instagramProspects.update(
    parsed.data.prospectId,
    { notes: parsed.data.notes === "" ? null : parsed.data.notes },
    "instagramProspect.notes",
  );
  if (!updated) return { ok: false, error: "That prospect no longer exists." };

  refresh();
  return { ok: true };
}
