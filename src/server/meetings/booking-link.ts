import { signLinkToken } from "@/server/crypto/links";

/**
 * The `{{bookingLink}}` merge field — `PLAN.md` §8 Phase 8.
 *
 * Phase 8's webhook receiver only earns its keep if something in the system
 * actually hands prospects a way to book. This is that something: the
 * workspace's Cal.com page, prefilled for one lead, with a signed reference
 * that comes back on the webhook.
 *
 * ## Why the reference matters
 *
 * The obvious way to match a booking to a lead is the attendee's email address,
 * and it works right up until someone books from their personal address, forwards
 * the mail to a colleague, or types a plus-alias. All three are common, and all
 * three produce a booking that lands in the app attached to nobody.
 *
 * So the link carries `metadata[ref]`, a signed token naming the workspace and
 * the lead. Cal.com passes `metadata` through to the webhook payload unchanged,
 * which turns lead matching from a guess into a lookup. The email match stays as
 * the fallback for a link the operator shared by hand.
 *
 * The token is signed, not encrypted, and unguessable in either direction — the
 * same construction the unsubscribe link and the tracking pixel already use, so
 * there is one place in the codebase that mints recipient-scoped tokens.
 *
 * ## Why this is a merge field and not a prompt variable
 *
 * §6's seeded `outreach.first_touch` prompt forbids any URL in the first email:
 * "the demo goes in the follow-up, only after they say yes." Exposing the link
 * to the model would invite it straight back in. A merge field is used only
 * where an operator typed it, which is the later, hand-written step where a
 * booking link belongs. See `docs/DECISIONS.md` D43.
 */

export interface BookingLinkLead {
  id: string;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
}

export interface BookingLinkInput {
  /** `workspaces.bookingUrl`. Null when the operator has not configured one. */
  bookingUrl: string | null;
  workspaceId: string;
  lead: BookingLinkLead;
}

/**
 * Cal.com's prefill parameters. Named here rather than inline so the reason
 * each one exists is written down once.
 */
const PREFILL = {
  /** Fills the "your name" field on the booking page. */
  name: "name",
  /** Fills "your email", and is what the confirmation is sent to. */
  email: "email",
} as const;

/** Where the signed lead reference travels. Cal.com echoes it on the webhook. */
export const REF_PARAM = "metadata[ref]";

/**
 * Builds the booking URL for one lead, or `null` when there is nothing to build
 * from.
 *
 * Returns `null` rather than throwing on a missing or malformed `bookingUrl`:
 * this runs inside `message.render`, and a template that cannot resolve a merge
 * value falls back to empty rather than failing a send — see the module note on
 * `src/server/campaigns/merge.ts`. An operator who has not set the link yet
 * should get an email without one, not a paused campaign.
 */
export function buildBookingLink(input: BookingLinkInput): string | null {
  const base = input.bookingUrl?.trim();
  if (!base) return null;

  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return null;
  }

  // Only http(s). A `javascript:` or `mailto:` value in this field would go out
  // in an email under the operator's name.
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;

  const name = [input.lead.firstName, input.lead.lastName]
    .filter((part) => part && part.trim().length > 0)
    .join(" ")
    .trim();

  if (name) url.searchParams.set(PREFILL.name, name);
  if (input.lead.email) url.searchParams.set(PREFILL.email, input.lead.email);

  url.searchParams.set(
    REF_PARAM,
    signLinkToken("booking", { workspaceId: input.workspaceId, leadId: input.lead.id }),
  );

  return url.toString();
}
