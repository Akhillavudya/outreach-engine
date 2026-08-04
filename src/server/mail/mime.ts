import { randomUUID } from "node:crypto";

/**
 * RFC 5322 message construction — the `raw` field Gmail's `messages.send`
 * takes.
 *
 * Written by hand rather than with a mail library because the message this
 * product sends is deliberately plain: two alternative bodies, no attachments,
 * no inline images beyond an optional tracking pixel. §3.3's whole argument for
 * sending from a real mailbox is that the mail should look like a person wrote
 * it, and an HTML-heavy template built by a mail framework is the thing that
 * makes a 1:1 email read as a campaign.
 *
 * The one place this file is security-critical is {@link headerLine}: any CR or
 * LF that reaches a header value lets an attacker-supplied subject or display
 * name inject arbitrary headers, including a second `Bcc`. Everything written
 * into a header goes through the sanitiser, without exception.
 */

/** RFC 5322 §2.1.1: 998 characters, excluding the CRLF. */
const MAX_LINE = 998;
/** RFC 2045 recommends 76 for base64 bodies. */
const BASE64_LINE = 76;
/** An encoded-word may not exceed 75 characters including the delimiters. */
const ENCODED_WORD_PAYLOAD = 45;

export interface MimeAddress {
  email: string;
  name?: string | null | undefined;
}

export interface MimeMessage {
  from: MimeAddress;
  to: MimeAddress;
  subject: string;
  text: string;
  html: string;
  /** Extra headers — `List-Unsubscribe` and threading live here. */
  headers?: Record<string, string | undefined>;
  /** Overridden only in tests, so a snapshot is not a moving target. */
  date?: Date;
  messageId?: string;
}

/**
 * Removes anything that could terminate a header line.
 *
 * Not "escapes" — removes. There is no legitimate CR, LF or NUL inside a
 * subject line or a display name, so passing one through in any encoded form
 * would only preserve an attack.
 */
export function sanitiseHeaderValue(value: string): string {
  return value.replace(/[\r\n\u0000]/g, " ").trim();
}

function isAscii(value: string): boolean {
  return /^[\x20-\x7e]*$/.test(value);
}

/**
 * RFC 2047 encoded-words, chunked so no single word exceeds 75 characters.
 *
 * Chunking is done on the *decoded* string rather than the base64 output, and
 * on whole code points, so a multi-byte character is never split across two
 * encoded words — which would decode to a replacement character in the
 * recipient's client.
 */
export function encodeHeaderValue(value: string): string {
  const clean = sanitiseHeaderValue(value);
  if (isAscii(clean)) return clean;

  const words: string[] = [];
  let chunk = "";

  for (const character of clean) {
    const candidate = chunk + character;
    if (Buffer.byteLength(candidate, "utf8") > ENCODED_WORD_PAYLOAD) {
      words.push(chunk);
      chunk = character;
    } else {
      chunk = candidate;
    }
  }
  if (chunk) words.push(chunk);

  return (
    words
      .map((word) => `=?UTF-8?B?${Buffer.from(word, "utf8").toString("base64")}?=`)
      // A space between encoded words is not part of the decoded text (RFC 2047
      // §6.2), so folding here is free.
      .join("\r\n ")
  );
}

/** `Display Name <address@example.com>`, encoded when the name is not ASCII. */
export function formatAddress(address: MimeAddress): string {
  const email = sanitiseHeaderValue(address.email);
  const name = address.name ? sanitiseHeaderValue(address.name) : "";
  if (!name) return email;

  const encoded = isAscii(name)
    ? // A quoted string cannot contain a bare " or \.
      `"${name.replace(/(["\\])/g, "\\$1")}"`
    : encodeHeaderValue(name);

  return `${encoded} <${email}>`;
}

function headerLine(name: string, value: string): string {
  const clean = sanitiseHeaderValue(value);
  if (clean.length === 0) return "";
  const line = `${name}: ${clean}`;
  // Long unstructured headers are folded rather than truncated: a URL in
  // List-Unsubscribe routinely exceeds the limit and must survive intact.
  return line.length <= MAX_LINE ? line : foldHeader(name, clean);
}

function foldHeader(name: string, value: string): string {
  const lines: string[] = [];
  let current = `${name}:`;

  for (const token of value.split(" ")) {
    if (current.length + token.length + 1 > MAX_LINE) {
      lines.push(current);
      current = ` ${token}`;
    } else {
      current += ` ${token}`;
    }
  }
  lines.push(current);
  return lines.join("\r\n");
}

function base64Body(value: string): string {
  const encoded = Buffer.from(value, "utf8").toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < encoded.length; i += BASE64_LINE) {
    lines.push(encoded.slice(i, i + BASE64_LINE));
  }
  return lines.join("\r\n");
}

/**
 * A boundary that cannot occur inside base64 output.
 *
 * Both bodies are base64-encoded, whose alphabet excludes `=` except as
 * padding and excludes `_`, so a boundary containing both can never collide
 * with content — no scanning required.
 */
function boundary(): string {
  return `==_outreach_${randomUUID().replace(/-/g, "")}_==`;
}

/**
 * Builds the message and returns it base64url-encoded, ready for Gmail's `raw`.
 *
 * Both bodies are base64 rather than quoted-printable or 8bit. It costs a third
 * more bytes and buys three things that matter more: UTF-8 survives any relay,
 * no line can exceed the RFC limit however long a URL in the body is, and the
 * encoder has no edge cases to get wrong.
 */
export function buildMimeMessage(message: MimeMessage): string {
  const separator = boundary();
  const date = message.date ?? new Date();
  const domain = message.from.email.split("@")[1] ?? "localhost";

  const headers = [
    headerLine("From", formatAddress(message.from)),
    headerLine("To", formatAddress(message.to)),
    headerLine("Subject", encodeHeaderValue(message.subject)),
    headerLine("Date", date.toUTCString().replace("GMT", "+0000")),
    headerLine("Message-ID", message.messageId ?? `<${randomUUID()}@${domain}>`),
    headerLine("MIME-Version", "1.0"),
    ...Object.entries(message.headers ?? {})
      .filter((entry): entry is [string, string] => Boolean(entry[1]))
      .map(([name, value]) => headerLine(name, value)),
    headerLine("Content-Type", `multipart/alternative; boundary="${separator}"`),
  ].filter((line) => line.length > 0);

  const body = [
    "",
    // Seen only by a client that understands no MIME at all. Kept short.
    "This is a message in MIME format.",
    "",
    `--${separator}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    base64Body(message.text),
    "",
    `--${separator}`,
    'Content-Type: text/html; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    base64Body(message.html),
    "",
    `--${separator}--`,
    "",
  ];

  return Buffer.from([...headers, ...body].join("\r\n"), "utf8").toString("base64url");
}

/** Test and debugging seam: the wire format {@link buildMimeMessage} encoded. */
export function decodeMimeMessage(raw: string): string {
  return Buffer.from(raw, "base64url").toString("utf8");
}
