"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { requireSession } from "@/server/auth";
import { scopedDb } from "@/server/db/scoped";

import { correctReplyIntent, CorrectionError } from "./correct";

/**
 * The UI's entry point into Phase 7.
 *
 * Thin, like `src/server/campaigns/actions.ts` and its siblings: authenticate,
 * validate, delegate, return a sentence. What a correction actually *does*
 * lives in `./correct.ts`, where the worker and the tests can reach it without
 * going through React.
 *
 * The workspace is re-derived from the session and never accepted as an
 * argument — a Server Action's arguments arrive from the browser and are
 * exactly as attacker-controlled as a request body.
 */

export type ActionResult<T> = { ok: true; data: T } | { ok: false; error: string };

const INBOX_PATH = "/inbox";

const correctSchema = z.object({
  replyId: z.uuid(),
  intent: z.enum([
    "positive",
    "interested_later",
    "neutral",
    "objection",
    "not_interested",
    "out_of_office",
    "unsubscribe_request",
    "wrong_person",
    "auto_reply",
  ]),
});

export async function correctReplyIntentAction(
  input: z.infer<typeof correctSchema>,
): Promise<ActionResult<{ summary: string }>> {
  const parsed = correctSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid request." };
  }

  const session = await requireSession();
  const data = scopedDb(session.workspaceId, { userId: session.userId });

  try {
    const result = await correctReplyIntent(data, parsed.data);

    revalidatePath(INBOX_PATH);
    revalidatePath("/leads");

    return {
      ok: true,
      data: {
        summary:
          result.kind === "unchanged"
            ? "No change — it was already labelled that."
            : result.summary,
      },
    };
  } catch (cause) {
    if (cause instanceof CorrectionError) return { ok: false, error: cause.message };
    throw cause;
  }
}
