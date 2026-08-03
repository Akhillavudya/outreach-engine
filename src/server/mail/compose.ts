import { textToHtml, wrapHtmlDocument } from "./body";
import { renderFooter, unsubscribeHeaders } from "./footer";
import { buildMimeMessage, type MimeAddress } from "./mime";
import { injectTrackingPixel } from "./tracking";

/**
 * Assembles one outbound email from the pieces the send job has.
 *
 * The order is fixed and the compliance parts are not parameters a caller can
 * omit: `postalAddress` and `unsubscribeUrl` are required by the type, so
 * §3.2's "in every outbound email" is enforced by the compiler rather than by
 * remembering. Tracking is the only optional element, and it is `null` unless
 * the campaign opted in (§3.2 again — it defaults off).
 *
 * Kept free of database and Next.js imports so the worker can call it directly.
 */

export interface ComposeInput {
  from: MimeAddress;
  to: MimeAddress;
  subject: string;
  /** Plain prose, as §6's schema returns it. Markup here is not interpreted. */
  body: string;
  /** From `workspaces.postalAddress`. */
  postalAddress: string;
  unsubscribeUrl: string;
  /** Signed pixel URL, or `null` when the campaign did not opt into tracking. */
  trackingPixelUrl?: string | null;
  /** Threading headers for a follow-up. Phase 6 populates these. */
  inReplyTo?: string | null;
  references?: string | null;
  /** Injected in tests so the message is deterministic. */
  date?: Date;
}

export interface ComposedEmail {
  /** base64url RFC 5322, for Gmail's `raw`. */
  raw: string;
  /** Stored on the message row, so the timeline shows what was actually sent. */
  text: string;
  html: string;
  subject: string;
}

export function composeEmail(input: ComposeInput): ComposedEmail {
  const footer = renderFooter({
    postalAddress: input.postalAddress,
    unsubscribeUrl: input.unsubscribeUrl,
    senderName: input.from.name,
  });

  const text = `${input.body.trim()}\n\n${footer.text}\n`;

  const html = injectTrackingPixel(
    wrapHtmlDocument(`${textToHtml(input.body)}\n${footer.html}`),
    input.trackingPixelUrl ?? null,
  );

  const raw = buildMimeMessage({
    from: input.from,
    to: input.to,
    subject: input.subject,
    text,
    html,
    headers: {
      ...unsubscribeHeaders(input.unsubscribeUrl),
      ...(input.inReplyTo ? { "In-Reply-To": input.inReplyTo } : {}),
      ...(input.references ? { References: input.references } : {}),
    },
    ...(input.date ? { date: input.date } : {}),
  });

  return { raw, text, html, subject: input.subject };
}
