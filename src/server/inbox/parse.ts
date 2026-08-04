import type { GmailMessage, GmailPart } from "@/server/clients/google";

/**
 * Turning a Gmail message into the few facts this system needs —
 * `PLAN.md` §5 `mailbox.sync`: "Match inbound messages to threads → create
 * `replies`, detect bounces from DSN messages."
 *
 * Every function here is pure and takes no database handle, which is the point:
 * §8 Phase 7's Definition of Done is three statements about *classification* —
 * out-of-office reschedules, a hard bounce suppresses, replies arrive — and each
 * one is decided by the code in this file and its sibling `bounce.ts`. Anything
 * decided by a pure function can be proven by a unit test with a real message
 * pasted into it, rather than only by an integration test with a fake mailbox.
 */

export interface MailHeader {
  name: string;
  value: string;
}

/**
 * One inbound message, flattened.
 *
 * `bodyText` is already stripped of quoted history — see {@link stripQuotedReply}
 * — because every consumer wants the new words: the classifier pays per token
 * for them, the snippet shows them, and the operator reads them.
 */
export interface InboundMessage {
  providerMessageId: string;
  providerThreadId: string;
  labelIds: string[];
  headers: MailHeader[];
  fromEmail: string | null;
  fromName: string | null;
  toEmails: string[];
  subject: string | null;
  receivedAt: Date;
  /** New words only. */
  bodyText: string;
  /** Everything, quoted history included — kept for the DSN parser. */
  rawBodyText: string;
  snippet: string;
  /**
   * The decoded `message/delivery-status` part, when this is a bounce report.
   *
   * Extracted here so `bounce.ts` operates on strings alone and can be tested
   * against a DSN pasted out of a real mailbox.
   */
  deliveryStatusText: string | null;
}

/* -------------------------------------------------------------------------
 * Headers
 * ---------------------------------------------------------------------- */

/** Header names are case-insensitive (RFC 5322 §2.2); Gmail preserves case. */
export function headerValue(
  headers: readonly MailHeader[] | undefined,
  name: string,
): string | null {
  if (!headers) return null;
  const wanted = name.toLowerCase();
  for (const header of headers) {
    if (header.name.toLowerCase() === wanted) return header.value;
  }
  return null;
}

const ADDRESS = /<([^>]+)>/;

/** `"Sam Patel" <sam@acme.com>` → `sam@acme.com`. Bare addresses pass through. */
export function parseAddress(value: string | null): string | null {
  if (!value) return null;
  const angled = ADDRESS.exec(value)?.[1];
  const candidate = (angled ?? value).trim().replace(/^["']|["']$/g, "");
  if (!candidate.includes("@")) return null;
  return candidate.toLowerCase();
}

/** The display name, where the sender supplied one. */
export function parseDisplayName(value: string | null): string | null {
  if (!value) return null;
  const withoutAddress = value.replace(/<[^>]*>/, "").trim();
  const unquoted = withoutAddress.replace(/^["']|["']$/g, "").trim();
  return unquoted.length > 0 && !unquoted.includes("@") ? unquoted : null;
}

/** Splits a `To:`/`Cc:` list, ignoring commas inside quoted display names. */
export function parseAddressList(value: string | null): string[] {
  if (!value) return [];
  const out: string[] = [];
  let current = "";
  let quoted = false;

  for (const char of value) {
    if (char === '"') quoted = !quoted;
    if (char === "," && !quoted) {
      out.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  out.push(current);

  return out
    .map((entry) => parseAddress(entry))
    .filter((entry): entry is string => entry !== null);
}

/* -------------------------------------------------------------------------
 * Bodies
 * ---------------------------------------------------------------------- */

export function decodeBase64Url(data: string | undefined): string {
  if (!data) return "";
  try {
    return Buffer.from(data, "base64url").toString("utf8");
  } catch {
    // A part whose body will not decode is not a reason to lose the message —
    // the headers alone still identify the thread and the sender.
    return "";
  }
}

/**
 * Walks a MIME tree collecting the first body of each type.
 *
 * Attachments are skipped by `filename`: a `text/plain` attachment is a file the
 * prospect sent, not the message they wrote, and including it would put a CV in
 * the classifier's prompt.
 */
function collectBodies(
  part: GmailPart | null | undefined,
  found: { text: string | null; html: string | null },
): void {
  if (!part) return;
  if (found.text !== null && found.html !== null) return;

  const mime = (part.mimeType ?? "").toLowerCase();
  const isAttachment = Boolean(part.filename && part.filename.length > 0);

  if (!isAttachment) {
    if (mime === "text/plain" && found.text === null && part.body?.data) {
      found.text = decodeBase64Url(part.body.data);
    } else if (mime === "text/html" && found.html === null && part.body?.data) {
      found.html = decodeBase64Url(part.body.data);
    }
  }

  for (const child of part.parts ?? []) collectBodies(child, found);
}

const BLOCK_TAGS = /<\/?(?:p|div|br|tr|li|h[1-6]|blockquote|table)\b[^>]*>/gi;

/**
 * A readable plain-text rendering of an HTML body.
 *
 * Deliberately crude — no parser dependency. This text is read by a language
 * model and shown as a snippet, and neither needs the markup to survive; what
 * they need is that a `</p>` becomes a line break rather than two words running
 * together.
 */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(BLOCK_TAGS, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Depth-first search for the first part of a given MIME type. */
export function findPart(
  part: GmailPart | null | undefined,
  mimeType: string,
): GmailPart | null {
  if (!part) return null;
  if ((part.mimeType ?? "").toLowerCase() === mimeType.toLowerCase()) return part;
  for (const child of part.parts ?? []) {
    const hit = findPart(child, mimeType);
    if (hit) return hit;
  }
  return null;
}

/** The message body: `text/plain` if there is one, otherwise the HTML flattened. */
export function decodeBody(payload: GmailPart | null | undefined): string {
  const found: { text: string | null; html: string | null } = { text: null, html: null };
  collectBodies(payload, found);

  if (found.text !== null && found.text.trim().length > 0) {
    return found.text.replace(/\r\n/g, "\n").trim();
  }
  if (found.html !== null) return htmlToText(found.html.replace(/\r\n/g, "\n"));
  return "";
}

/**
 * The markers that begin quoted history, in the forms the common clients use.
 *
 * Anchored to the start of a line. `On … wrote:` can wrap across two lines in
 * Gmail, which is why the `wrote:` half is optional when the line starts with a
 * date-like `On `.
 */
const QUOTE_MARKERS: RegExp[] = [
  /^>{1,}\s?/,
  /^On .+ wrote:\s*$/i,
  /^On .+(?:,|at) .+$/i,
  /^-{2,}\s*Original Message\s*-{2,}\s*$/i,
  /^_{5,}\s*$/,
  /^-{5,}\s*$/,
  /^From:\s.+$/i,
  /^Sent from my \w+/i,
  /^\s*Le .+ a écrit\s*:\s*$/i,
  /^Am .+ schrieb .+:\s*$/i,
];

/**
 * Everything the prospect typed *this time*, without the thread beneath it.
 *
 * Worth doing rather than sending the whole thing to the model: the quoted
 * history is our own outreach email, and a classifier shown our pitch under
 * their two-word answer routinely classifies the pitch. It is also the
 * difference between a 60-token prompt and a 900-token one on every reply.
 *
 * Conservative by design — if stripping would leave nothing, the original is
 * returned. An over-eager strip that empties the body would send the classifier
 * a blank message, which is worse than sending it too much.
 */
export function stripQuotedReply(text: string): string {
  const lines = text.split("\n");

  let cut = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (QUOTE_MARKERS.some((marker) => marker.test(line))) {
      cut = i;
      break;
    }
  }

  const kept = lines
    .slice(0, cut)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return kept.length > 0 ? kept : text.trim();
}

/* -------------------------------------------------------------------------
 * Automatic mail
 * ---------------------------------------------------------------------- */

export type AutoReplyKind = "out_of_office" | "auto_reply";

/**
 * Subjects that name an absence rather than a machine.
 *
 * Only used to choose *which* automatic reply this is, never to decide that a
 * message is automatic — a human writing "sorry, I was out of office last week"
 * must not be reclassified by a subject line.
 */
const OUT_OF_OFFICE = new RegExp(
  [
    "out of (?:the )?office",
    "\\bo\\.?o\\.?o\\.?\\b",
    "auto(?:matic)?[- ]?reply",
    "autoreply",
    "away from (?:my|the) (?:desk|office|email)",
    "annual leave",
    "on leave",
    "on holiday",
    "on vacation",
    "maternity leave",
    "paternity leave",
    "parental leave",
    "abwesenheit",
    "absence du bureau",
    "fuori sede",
  ].join("|"),
  "i",
);

export interface AutoReplyVerdict {
  automatic: boolean;
  kind: AutoReplyKind | null;
  /** Which header or pattern decided it, for the timeline and the log. */
  evidence: string | null;
}

/**
 * Whether this message was generated by a machine, decided from headers.
 *
 * `PLAN.md` §5: "Auto-replies and out-of-office **do not** count as replies in
 * analytics and **do not** stop the sequence — they reschedule it." That rule is
 * only as good as this function, so it is deliberately header-first rather than
 * model-first:
 *
 *  - RFC 3834's `Auto-Submitted` is *designed* for exactly this question and is
 *    definitive when present. Anything other than `no` means automatic.
 *  - `Precedence: bulk` / `list` and `X-Autoreply` / `X-Autorespond` cover the
 *    older clients that predate it.
 *  - A subject match alone is a *weak* signal and never decides on its own, for
 *    the reason above the pattern.
 *
 * Running before the model also means the common case costs nothing: an
 * operator sending 200 emails a week collects a lot of vacation responders, and
 * none of them need to be paid for.
 */
export function detectAutoReply(headers: readonly MailHeader[]): AutoReplyVerdict {
  const subject = headerValue(headers, "subject") ?? "";
  const looksOutOfOffice = OUT_OF_OFFICE.test(subject);
  const asKind = (): AutoReplyKind => (looksOutOfOffice ? "out_of_office" : "auto_reply");

  const autoSubmitted = headerValue(headers, "auto-submitted");
  if (autoSubmitted && autoSubmitted.trim().toLowerCase() !== "no") {
    return {
      automatic: true,
      kind: asKind(),
      evidence: `Auto-Submitted: ${autoSubmitted.trim()}`,
    };
  }

  for (const name of ["x-autoreply", "x-autorespond", "x-vacation-message"]) {
    const value = headerValue(headers, name);
    if (value !== null) {
      return { automatic: true, kind: asKind(), evidence: `${name}: ${value}` };
    }
  }

  const precedence = headerValue(headers, "precedence")?.trim().toLowerCase();
  if (precedence === "bulk" || precedence === "auto_reply" || precedence === "list") {
    return { automatic: true, kind: asKind(), evidence: `Precedence: ${precedence}` };
  }

  // Microsoft Exchange marks its own out-of-office this way and omits
  // `Auto-Submitted` on some versions.
  const suppress = headerValue(headers, "x-auto-response-suppress");
  if (suppress && looksOutOfOffice) {
    return {
      automatic: true,
      kind: "out_of_office",
      evidence: `X-Auto-Response-Suppress with an out-of-office subject`,
    };
  }

  return { automatic: false, kind: null, evidence: null };
}

/**
 * A date the sender said they are back, if their auto-reply names one.
 *
 * Used to schedule the follow-up for the day after they return rather than a
 * flat three days later — following up on the morning someone lands back at
 * their desk with 400 unread emails is the worst possible timing, and a
 * responder that says "back on the 14th" has told us how to avoid it.
 *
 * Returns null on anything ambiguous. A wrong date here delays a sequence by
 * months, so the bar for accepting one is high.
 */
export function parseReturnDate(text: string, now: Date): Date | null {
  const match =
    /\b(?:back|return(?:ing)?|until|till|til)\b[^.\n]{0,40}?\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/i.exec(
      text,
    ) ??
    /\b(?:back|return(?:ing)?|until|till|til)\b[^.\n]{0,40}?\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?\b/i.exec(
      text,
    );

  if (!match) return null;

  const MONTHS = [
    "jan",
    "feb",
    "mar",
    "apr",
    "may",
    "jun",
    "jul",
    "aug",
    "sep",
    "oct",
    "nov",
    "dec",
  ];
  const first = match[1] ?? "";
  const second = match[2] ?? "";
  const dayText = /^\d/.test(first) ? first : second;
  const monthText = /^\d/.test(first) ? second : first;

  const day = Number(dayText);
  const month = MONTHS.indexOf(monthText.slice(0, 3).toLowerCase());
  if (month < 0 || !Number.isInteger(day) || day < 1 || day > 31) return null;

  // No year is ever given, so assume the next occurrence: a "back on 4 January"
  // read in December means next year, not eleven months ago.
  let candidate = new Date(Date.UTC(now.getUTCFullYear(), month, day, 9, 0, 0));
  if (candidate.getTime() < now.getTime()) {
    candidate = new Date(Date.UTC(now.getUTCFullYear() + 1, month, day, 9, 0, 0));
  }

  // A responder promising a return date a year out is a parse artefact.
  const MAX_AHEAD_MS = 180 * 24 * 60 * 60 * 1_000;
  if (candidate.getTime() - now.getTime() > MAX_AHEAD_MS) return null;

  return candidate;
}

/* -------------------------------------------------------------------------
 * Assembly
 * ---------------------------------------------------------------------- */

/** How much body text is kept. Longer than any reply, shorter than a thread. */
export const BODY_LIMIT = 8_000;

export function parseInboundMessage(message: GmailMessage): InboundMessage {
  const headers = message.payload?.headers ?? [];
  const raw = decodeBody(message.payload).slice(0, BODY_LIMIT);
  const from = headerValue(headers, "from");

  return {
    providerMessageId: message.id,
    providerThreadId: message.threadId,
    labelIds: message.labelIds,
    headers,
    fromEmail: parseAddress(from),
    fromName: parseDisplayName(from),
    toEmails: [
      ...parseAddressList(headerValue(headers, "to")),
      ...parseAddressList(headerValue(headers, "delivered-to")),
    ],
    subject: headerValue(headers, "subject"),
    // Gmail always sets `internalDate`; the fallback keeps `receivedAt` NOT NULL
    // satisfiable rather than failing the whole sync over one odd message.
    receivedAt: message.receivedAt ?? new Date(),
    bodyText: stripQuotedReply(raw),
    rawBodyText: raw,
    snippet: message.snippet.trim(),
    deliveryStatusText:
      decodeBase64Url(findPart(message.payload, "message/delivery-status")?.body?.data) ||
      null,
  };
}
