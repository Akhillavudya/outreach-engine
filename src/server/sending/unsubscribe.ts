import { and, eq, inArray } from "drizzle-orm";

import type { LinkClaims } from "@/server/crypto/links";
import type { ScopedDb } from "@/server/db/scoped";
import { emailDomain } from "@/server/leads/normalise";
import { isUniqueViolation } from "@/server/leads/repository";
import { hashEmail } from "@/server/leads/suppression";

/**
 * What happens when a recipient unsubscribes — `PLAN.md` §3.2: "Unsubscribe
 * link in every outbound email, HMAC-signed token, one-click, no login.
 * Suppression list is workspace-wide and checked at send time."
 *
 * An unsubscribe is four writes, and all four must happen or none of them:
 *
 *  1. a `suppressions` row, so the address can never be imported or sent to
 *     again — even after the lead is deleted, because the row holds a hash;
 *  2. `doNotContact` on the lead, so every screen shows it;
 *  3. every active enrolment stopped, so a scheduled follow-up does not go out
 *     tomorrow to someone who asked today;
 *  4. an activity row, because §4 requires every state change on the timeline.
 *
 * Writes 2–4 run in one transaction for that reason. Write 1 is deliberately
 * *outside* it and first, for two reasons that point the same way:
 *
 *  - **Postgres aborts a transaction on any statement error**, including the
 *    unique violation this relies on to be idempotent (§0 rule 7). Absorbing
 *    that conflict inside the transaction leaves every later statement failing
 *    with `25P02` — the catch swallows the error and the transaction is dead
 *    anyway. Outside, the conflict is recoverable, as intended.
 *  - **The resulting failure window is the safe one.** If the process dies
 *    between the suppression and the rest, the address is on the list and §3.2
 *    checks that list immediately before every send — so the scheduled
 *    follow-up is refused regardless of the enrolment still looking active. The
 *    opposite order would leave a stopped enrolment and a contactable address.
 */

export type UnsubscribeSource = "one_click" | "confirmed_link";

export interface UnsubscribeResult {
  /** False when this call is what suppressed the address. */
  alreadySuppressed: boolean;
  /** How many active enrolments this call stopped. */
  enrollmentsStopped: number;
  /** True when the token verified but the lead has since been purged. */
  leadMissing: boolean;
}

/**
 * Suppresses an address and stops everything scheduled for it.
 *
 * Idempotent by construction, not by checking first: the unique index on
 * `(workspaceId, emailHash)` decides whether this is the first unsubscribe, and
 * a conflict is absorbed (§0 rule 7). That matters here more than most places —
 * a mail client that retries the one-click POST, and the recipient who then also
 * clicks the visible link, are both ordinary.
 *
 * Never throws for "already unsubscribed". The recipient asked to be left alone;
 * the only acceptable answer to asking twice is the same one as asking once.
 */
export async function recordUnsubscribe(
  data: ScopedDb,
  claims: LinkClaims,
  source: UnsubscribeSource,
): Promise<UnsubscribeResult> {
  const lead = await data.leads.findById(claims.leadId);

  // A valid token for a lead that no longer exists. §3.2's purge deletes the
  // lead and leaves the suppression hash behind, so this is the *expected*
  // state for someone who was already erased — report success and write
  // nothing, because there is no longer a row to attach anything to.
  if (!lead) {
    return { alreadySuppressed: true, enrollmentsStopped: 0, leadMissing: true };
  }

  // First, and outside the transaction below. See the module comment.
  const alreadySuppressed = lead.email
    ? !(await insertSuppression(data, lead.email, source))
    : true;

  return data.transaction(async (tx) => {
    // Written unconditionally: a lead can be suppressed by an earlier import or
    // by hand and still be marked contactable, and this is the moment to make
    // the two agree.
    if (!lead.doNotContact || lead.stage !== "unsubscribed") {
      await tx.leads.update(
        lead.id,
        { doNotContact: true, stage: "unsubscribed" },
        "lead.unsubscribed",
      );
    }

    const enrollmentsStopped = await stopEnrollments(tx, lead.id);

    // The event is attributed to the message that carried the link where the
    // token names one. Without it the operator can see *that* someone left but
    // not which email did it, which is the single most useful thing to know.
    if (claims.messageId) {
      await recordUnsubscribeEvent(tx, claims.messageId);
    }

    await tx.activities.insert(
      {
        leadId: lead.id,
        // The prospect acted, but `activity_actor` names the three actors
        // *inside* this system and a recipient is not one of them. `system`
        // is the honest value; the summary says who really did it.
        actor: "system",
        type: "unsubscribed",
        summary: alreadySuppressed
          ? "Unsubscribe link used again — already on the suppression list."
          : "Unsubscribed. Added to the suppression list and removed from all sequences.",
        metadata: {
          source,
          ...(claims.messageId ? { messageId: claims.messageId } : {}),
          enrollmentsStopped,
        },
      },
      "lead.unsubscribed",
    );

    return { alreadySuppressed, enrollmentsStopped, leadMissing: false };
  });
}

/** @returns True when this call created the row; false when it already existed. */
async function insertSuppression(
  data: ScopedDb,
  email: string,
  source: UnsubscribeSource,
): Promise<boolean> {
  try {
    await data.suppressions.insert(
      {
        emailHash: hashEmail(email),
        domain: emailDomain(email),
        reason: "unsubscribed",
        notes:
          source === "one_click"
            ? "One-click unsubscribe from the email client."
            : "Unsubscribe link in the email footer.",
      },
      "suppression.unsubscribed",
    );
    return true;
  } catch (cause) {
    // §0 rule 7: the constraint is the idempotency mechanism, so a conflict is
    // an answer ("already suppressed"), not a failure.
    if (!isUniqueViolation(cause)) throw cause;
    return false;
  }
}

/**
 * §4's `stopped_unsubscribed`. Only enrolments that are still running are
 * touched — a `stopped_replied` enrolment already ended for a better reason,
 * and overwriting it would lose why the sequence actually stopped.
 */
const RUNNING: readonly ["active", "paused"] = ["active", "paused"];

async function stopEnrollments(data: ScopedDb, leadId: string): Promise<number> {
  const running = await data.enrollments.findMany({
    where: (t) => and(eq(t.leadId, leadId), inArray(t.status, [...RUNNING])),
  });

  for (const enrollment of running) {
    await data.enrollments.update(
      enrollment.id,
      {
        status: "stopped_unsubscribed",
        nextRunAt: null,
        completedAt: new Date(),
      },
      "enrollment.stopped_unsubscribed",
    );
  }

  return running.length;
}

/**
 * Records the unsubscribe against the message that carried the link.
 *
 * The message id is checked against this workspace through `scopedDb` before it
 * is written, so a token minted for one workspace cannot attach an event to
 * another's message even if the ids were somehow known.
 */
async function recordUnsubscribeEvent(data: ScopedDb, messageId: string): Promise<void> {
  const message = await data.messages.findById(messageId);
  if (!message) return;

  await data.emailEvents.insert(
    { messageId, type: "unsubscribe", occurredAt: new Date() },
    "email_event.unsubscribe",
  );
}
