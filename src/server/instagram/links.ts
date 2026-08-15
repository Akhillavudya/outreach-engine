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
 * Both links for one prospect.
 *
 * Shaped like `links.py`'s `both()` for the same reason it is: which link is
 * the useful one is a property of the machine and the moment, not something
 * this code can decide, so the UI is handed the pair and shows both.
 */
export function linksFor(handle: string | null | undefined): {
  dm: string;
  profile: string;
} {
  return { dm: dmUrl(handle), profile: profileUrl(handle) };
}
