/**
 * Instagram deep links.
 *
 * The Lead Generator's `cockpit/links.py` builds `wa.me/<number>?text=<message>`
 * and WhatsApp opens with the message already in the box. **Instagram has no
 * equivalent.** There is no documented or undocumented parameter that pre-fills
 * a DM — not on `ig.me`, not on `instagram.com/direct`, not on the
 * `instagram://` app scheme. Meta removed the last of them years ago.
 *
 * So the flow here is one step longer than the WhatsApp one, and the extra step
 * is a paste:
 *
 *   1. the message is written to the clipboard
 *   2. `ig.me/m/<handle>` opens the thread
 *   3. the operator pastes and sends
 *
 * This module does not pretend otherwise. A `?text=` that Instagram silently
 * ignores would look like it worked right up until the operator sent an empty
 * message, so none is emitted.
 */

/** Instagram's own rules: letters, digits, underscore, full stop, max 30. */
const HANDLE_PATTERN = /^[a-zA-Z0-9._]{1,30}$/;

/** Strips a leading `@` and whitespace. Returns `null` if nothing usable is left. */
export function normaliseHandle(value: string | null | undefined): string | null {
  const handle = (value ?? "").trim().replace(/^@/, "");
  if (!HANDLE_PATTERN.test(handle)) return null;
  if (!/[a-zA-Z0-9_]/.test(handle)) return null;
  return handle;
}

/**
 * The DM thread for an account.
 *
 * `ig.me/m/<handle>` is Meta's own short link for "message this account". It
 * hands off to the installed app on mobile and to the web inbox on desktop, and
 * unlike `instagram.com/direct/t/<id>` it needs no pre-existing thread — which
 * matters, because every prospect here is by definition someone never messaged
 * before.
 */
export function dmUrl(handle: string | null | undefined): string {
  const name = normaliseHandle(handle);
  return name ? `https://ig.me/m/${name}` : "";
}

/** The public profile. Opened to read the bio link and recent posts before writing. */
export function profileUrl(handle: string | null | undefined): string {
  const name = normaliseHandle(handle);
  return name ? `https://www.instagram.com/${name}/` : "";
}

/**
 * What to type into Google Maps to find this business.
 *
 * The two facts are joined rather than searched separately because a business
 * name alone is ambiguous across cities — there is an "Urban Dental" in most of
 * them — and the whole value of the link is that it lands on *this* one.
 */
function searchTerms(
  business: string | null | undefined,
  area: string | null | undefined,
  place: string | null | undefined,
): string {
  return [business, area, place]
    .map((part) => (part ?? "").trim())
    .filter((part) => part.length > 0)
    // De-duplicated case-insensitively: `area` is frequently "Police Bazar,
    // Shillong" and `place` is "Shillong", and "Shillong Shillong" narrows
    // nothing while looking like a bug.
    .filter((part, index, all) => {
      const lower = part.toLowerCase();
      return all.findIndex((other) => other.toLowerCase() === lower) === index;
    })
    .join(" ");
}

/**
 * The business on Google Maps.
 *
 * `google.com/maps/search/?api=1&query=` is Maps' documented URL scheme and
 * needs no key, no billing account and no client library — it is a search box
 * addressed by URL. That matters: the Places *API* would answer this properly
 * with a rating and a phone number, and it requires a card on file
 * (`docs/FREE_TIER.md`), so what this application ships is the link and the
 * operator's own eyes at the other end of it.
 *
 * Returns `""` when there is nothing to search for, which the UI renders as a
 * dash rather than a link to an empty search.
 */
export function mapsUrl(
  business: string | null | undefined,
  area?: string | null,
  place?: string | null,
): string {
  const query = searchTerms(business, area, place);
  if (!query) return "";
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
}

/**
 * The business on Google Web Search.
 *
 * The companion to the Maps link and not a duplicate of it: Maps answers "where
 * are they and are they real", plain search answers "do they have a site
 * anywhere other than the one in their bio". The second question is the one
 * that stops a pitch about a missing website going to a business that has one.
 */
export function searchUrl(
  business: string | null | undefined,
  area?: string | null,
  place?: string | null,
): string {
  const query = searchTerms(business, area, place);
  if (!query) return "";
  return `https://www.google.com/search?q=${encodeURIComponent(query)}`;
}

/**
 * Every outbound link for one prospect.
 *
 * Shaped like `links.py`'s `both()` for the same reason it is: which link is
 * the useful one is a property of the machine and the moment, not something
 * this code can decide, so the UI is handed the set and shows them all.
 */
export function linksFor(
  handle: string | null | undefined,
  business?: string | null,
  area?: string | null,
  place?: string | null,
): {
  dm: string;
  profile: string;
  maps: string;
  search: string;
} {
  // Falls back to the handle when the account has no display name — it is a
  // poor search term and a better one than nothing, and plenty of business
  // accounts are named exactly what they do.
  const name = (business ?? "").trim() || (normaliseHandle(handle) ?? "");

  return {
    dm: dmUrl(handle),
    profile: profileUrl(handle),
    maps: mapsUrl(name, area, place),
    search: searchUrl(name, area, place),
  };
}
