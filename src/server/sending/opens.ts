import type { LinkClaims } from "@/server/crypto/links";
import type { ScopedDb } from "@/server/db/scoped";
import { isUniqueViolation } from "@/server/leads/repository";

/**
 * Open tracking — `PLAN.md` §8 Phase 5: "Tracking pixel endpoint
 * (rate-limited, opt-in per campaign)", and §4's dedupe rule: "dedupe opens by
 * `(messageId, type, date_trunc('minute', occurredAt))`."
 *
 * Open data is the least trustworthy signal this system collects. Apple Mail
 * Privacy Protection fetches every pixel in every message whether or not it was
 * read; corporate scanners do the same; an image blocked by default never
 * fetches at all. So an open is recorded as *evidence*, never as a fact the
 * system acts on — nothing schedules, skips or scores on the strength of one.
 * §3.2 makes it opt-in per campaign and off by default for the same reason.
 *
 * What it *is* good for is the operator's own reading of a lead: a timeline
 * that shows the mail was fetched three times from two cities is worth seeing,
 * as long as nothing pretends it means the prospect read it.
 */

export type OpenOutcome =
  /** First open of this message — the lead's stage advanced. */
  | { kind: "first" }
  /** A real open, but not this message's first. */
  | { kind: "repeat" }
  /** Same message inside the same minute — §4's dedupe window. */
  | { kind: "duplicate" }
  /** Token verified but names a message this workspace does not have. */
  | { kind: "unknown_message" };

export interface OpenContext {
  ip: string | null;
  userAgent: string | null;
  now?: Date;
}

/**
 * Records one pixel fetch.
 *
 * @param claims Verified token claims. `messageId` is required in practice —
 *   a pixel token is only ever minted alongside a message — and a token without
 *   one is treated as unrecognised rather than attributed to a guess.
 */
export async function recordOpen(
  data: ScopedDb,
  claims: LinkClaims,
  context: OpenContext,
): Promise<OpenOutcome> {
  if (!claims.messageId) return { kind: "unknown_message" };

  // Scoped: a message id from another workspace matches zero rows here, so a
  // token cannot be replayed across tenants to plant an event.
  const message = await data.messages.findById(claims.messageId);
  if (!message || message.leadId !== claims.leadId) return { kind: "unknown_message" };

  const now = context.now ?? new Date();

  try {
    await data.emailEvents.insert(
      {
        messageId: message.id,
        type: "open",
        occurredAt: now,
        ip: context.ip,
        userAgent: context.userAgent,
      },
      "email_event.open",
    );
  } catch (cause) {
    // §4's dedupe index doing its job: a mail client that fetches the pixel
    // three times while rendering is one open, and §0 rule 7 says the
    // constraint decides that rather than a check-then-write.
    if (!isUniqueViolation(cause)) throw cause;
    return { kind: "duplicate" };
  }

  const lead = await data.leads.findById(claims.leadId);
  if (!lead) return { kind: "repeat" };

  // Only `contacted` advances. A lead who has since replied or booked is
  // further along, and an image fetch must never walk a stage backwards.
  if (lead.stage !== "contacted") return { kind: "repeat" };

  await data.leads.update(lead.id, { stage: "opened" }, "lead.opened");

  // One activity row, on the first open only. Writing one per fetch would bury
  // the replies and meetings that the timeline exists to show.
  await data.activities.insert(
    {
      leadId: lead.id,
      actor: "system",
      type: "email_opened",
      summary: `Email opened — ${message.subject ?? "no subject"}. Open tracking is unreliable; treat as a hint.`,
      metadata: { messageId: message.id },
    },
    "email_event.open",
  );

  return { kind: "first" };
}
