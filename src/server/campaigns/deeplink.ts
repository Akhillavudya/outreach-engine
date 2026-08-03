/**
 * Deep links for the manual-assist channels — `PLAN.md` §3.1.
 *
 * "For LinkedIn messaging: build it as a **manual-assist channel**. The system
 * generates the message, shows a copy button and a deep link to the
 * conversation, and the operator logs the send with one click. Same for
 * WhatsApp (`wa.me` click-to-chat + manual log)."
 *
 * The whole value of this module is what it does *not* do. It builds a URL for
 * a human to click. Nothing in this codebase fetches a LinkedIn profile,
 * authenticates to LinkedIn, or posts to WhatsApp — automated outreach on
 * either gets the account restricted, and for a one-person agency that account
 * *is* the business.
 */

export type DeepLink =
  | { ok: true; url: string }
  /** Shown to the operator as an explanation, never hidden — see `/tasks`. */
  | { ok: false; reason: string };

/**
 * The conversation link for a lead, which is simply the URL the operator
 * stored.
 *
 * Verbatim on purpose: §3.1 keeps `linkedinUrl` as "a plain field on the lead
 * for every adapter. The operator opens it in their own browser." Rewriting it
 * into a messaging URL would mean guessing at LinkedIn's routing, which changes.
 *
 * The scheme is checked because this value ends up in an `href`, and a stored
 * `javascript:` URL would otherwise be a script the operator runs by clicking a
 * task in their own app.
 */
export function linkedinDeepLink(linkedinUrl: string | null | undefined): DeepLink {
  const url = linkedinUrl?.trim();
  if (!url) {
    return {
      ok: false,
      reason:
        "This lead has no LinkedIn URL. Add one on the lead to open the conversation.",
    };
  }

  if (!/^https?:\/\//i.test(url)) {
    return {
      ok: false,
      reason: "The stored LinkedIn URL is not a web address. Fix it on the lead.",
    };
  }

  return { ok: true, url };
}

/** Shortest and longest plausible international subscriber numbers (E.164). */
const MIN_DIGITS = 8;
const MAX_DIGITS = 15;

/**
 * A phone number as `wa.me` wants it: digits only, no `+`, country code first.
 *
 * @returns `null` when the number cannot be a full international number. A
 *   seven-digit local number is not one, and linking to it would open a chat
 *   with whoever holds that number in the operator's own country code.
 */
export function normalisePhone(phone: string | null | undefined): string | null {
  if (!phone) return null;

  let digits = phone.replace(/\D/g, "");
  // `00` is the international access prefix in most of the world; `wa.me` wants
  // the country code bare.
  if (digits.startsWith("00")) digits = digits.slice(2);

  if (digits.length < MIN_DIGITS || digits.length > MAX_DIGITS) return null;
  return digits;
}

/**
 * A click-to-chat link with the drafted message pre-filled.
 *
 * The operator still presses send in WhatsApp — this only saves the paste.
 */
export function whatsappDeepLink(
  phone: string | null | undefined,
  message: string,
): DeepLink {
  const digits = normalisePhone(phone);
  if (!digits) {
    return {
      ok: false,
      reason: phone?.trim()
        ? "That phone number is not a full international number. Add the country code on the lead."
        : "This lead has no phone number. Add one to open a WhatsApp chat.",
    };
  }

  const text = message.trim();
  const query = text.length > 0 ? `?text=${encodeURIComponent(text)}` : "";
  return { ok: true, url: `https://wa.me/${digits}${query}` };
}
