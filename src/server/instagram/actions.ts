"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { requireSession } from "@/server/auth";
import { scopedDb, type ScopedDb } from "@/server/db/scoped";
import { enqueueInstagramScrape } from "@/server/jobs/queue";

import { draftForProspect, DraftError } from "./draft";
import {
  activeRun,
  FINISHED_STATUSES,
  INSTAGRAM_STATUSES,
  type InstagramStatus,
} from "./repository";
import { searchParamsSchema } from "./search";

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
