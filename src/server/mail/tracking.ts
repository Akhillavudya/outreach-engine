import { escapeHtml } from "./body";

/**
 * The open-tracking pixel — `PLAN.md` §3.2.
 *
 * "Open tracking is opt-in per campaign, defaults off. Apple Mail Privacy
 * Protection makes open rates mostly noise anyway; the UI must label open rate
 * as unreliable and never use it as a headline metric."
 *
 * That constraint shapes this module more than anything technical. The pixel is
 * injected only when a caller passes a URL, and the only caller that has one is
 * a send whose campaign set `trackOpens`. There is no default, no environment
 * flag, and no way to turn it on globally.
 *
 * The pixel is added to the HTML part only. Putting a tracker in the plain-text
 * part is impossible anyway, and a text-only reader is exactly the recipient
 * most likely to object to being measured.
 */

/**
 * The smallest thing that can be requested.
 *
 * 1x1, transparent, `aria-hidden`, empty `alt`. A screen reader must not
 * announce it, and a client that blocks remote images should show nothing where
 * it sat rather than a broken-image placeholder.
 */
export function pixelTag(url: string): string {
  return `<img src="${escapeHtml(url)}" width="1" height="1" alt="" aria-hidden="true" style="display:block;width:1px;height:1px;border:0" />`;
}

/**
 * Places the pixel at the end of the document body.
 *
 * Last rather than first on purpose: a client that stops rendering partway
 * through — or a recipient who never scrolls — has still seen the message, and
 * a tracker that fires before the content loads measures delivery, not reading.
 * At the end it is at least measuring something closer to the truth.
 *
 * @param html The rendered HTML part.
 * @param url The signed pixel URL, or `null` when the campaign did not opt in —
 *   in which case the HTML is returned untouched.
 */
export function injectTrackingPixel(html: string, url: string | null): string {
  if (!url) return html;

  const closing = html.lastIndexOf("</body>");
  if (closing === -1) return `${html}\n${pixelTag(url)}`;

  return `${html.slice(0, closing)}${pixelTag(url)}\n${html.slice(closing)}`;
}

/**
 * A 1x1 transparent GIF, for the endpoint to return.
 *
 * 42 bytes, and the smallest image every mail client will render. A PNG is
 * larger and a 204 with no body makes some clients retry.
 */
export const TRANSPARENT_GIF = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64",
);
