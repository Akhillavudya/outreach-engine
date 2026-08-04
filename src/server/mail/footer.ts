import { escapeHtml } from "./body";

/**
 * The compliance footer — `PLAN.md` §3.2.
 *
 * Two things are required in the footer of every outbound email:
 *
 *  - **A physical postal address**, "from workspace settings. Required by
 *    CAN-SPAM; sensible everywhere."
 *  - **An unsubscribe link**, "HMAC-signed token, one-click, no login".
 *
 * Neither is optional and neither is configurable per campaign, which is why
 * this is a function every send path goes through rather than a template the
 * operator could edit. {@link assertFooterReady} is what turns a missing postal
 * address into a refusal to send rather than an email that quietly ships
 * without one.
 *
 * The footer is written to be small and unremarkable. A large branded footer on
 * a 120-word 1:1 email is the visual tell that it came from a sending tool.
 */

export interface FooterInput {
  /** From `workspaces.postalAddress`. Required. */
  postalAddress: string;
  unsubscribeUrl: string;
  /** Shown as the sender in the footer sentence. */
  senderName?: string | null | undefined;
}

export class FooterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FooterError";
  }
}

/**
 * @throws {FooterError} if the workspace has no postal address configured.
 *   Called before the message is rendered so the operator sees "set your
 *   postal address" rather than a mysteriously skipped send.
 */
export function assertFooterReady(
  postalAddress: string | null | undefined,
): asserts postalAddress is string {
  if (!postalAddress || postalAddress.trim().length === 0) {
    throw new FooterError(
      "This workspace has no postal address. Every outbound email must carry one (§3.2) — add it in Settings before sending.",
    );
  }
}

/** Collapses a multi-line address onto one line for the plain-text part. */
function oneLine(address: string): string {
  return address
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join(", ");
}

export interface RenderedFooter {
  text: string;
  html: string;
}

export function renderFooter(input: FooterInput): RenderedFooter {
  assertFooterReady(input.postalAddress);

  const address = oneLine(input.postalAddress);
  const sender = input.senderName?.trim();
  const sentBy = sender ? `${sender}, ` : "";

  return {
    // Two hyphens and a space is the conventional signature separator; many
    // clients hide everything below it when quoting a reply, which keeps the
    // footer out of the conversation the operator is trying to have.
    text: `-- \n${sentBy}${address}\nUnsubscribe: ${input.unsubscribeUrl}`,
    html: [
      '<p style="color:#666;font-size:12px;margin-top:24px">',
      `${escapeHtml(sentBy)}${escapeHtml(address)}<br />`,
      `<a href="${escapeHtml(input.unsubscribeUrl)}">Unsubscribe</a>`,
      "</p>",
    ].join("\n"),
  };
}

/**
 * `List-Unsubscribe` and `List-Unsubscribe-Post` — §3.2.
 *
 * These are what Gmail and Outlook read to show their own native "unsubscribe"
 * control next to the sender name. That control is the thing a recipient
 * reaches for *instead of* the spam button, so emitting these headers protects
 * the sending domain's reputation more than the footer link does.
 *
 * `List-Unsubscribe-Post` opts into RFC 8058 one-click: the mail client POSTs
 * to the URL itself and the recipient never leaves their inbox. It is only
 * valid alongside an `https` URL, so it is emitted together with one and never
 * alone.
 */
export function unsubscribeHeaders(url: string): Record<string, string> {
  return {
    "List-Unsubscribe": `<${url}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
}
