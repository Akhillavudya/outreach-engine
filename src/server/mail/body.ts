/**
 * Turning the model's plain-text body into the HTML alternative.
 *
 * §6 constrains the generated email to "under 120 words, one clear ask" and the
 * model returns plain prose — there is no markup to render. The HTML part
 * exists because a mail client that prefers `text/html` will otherwise show the
 * plain part in a monospace font, which looks like a system notification rather
 * than a person typing.
 *
 * So the HTML here is deliberately minimal: paragraphs, line breaks, and
 * whatever font the recipient's client already uses. No wrapper table, no
 * inline CSS reset, no web font, no logo. §3.3's case for sending from a real
 * mailbox is deliverability, and a message whose HTML looks like a marketing
 * template is the one that lands in Promotions.
 */

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/**
 * Escapes text for inclusion in HTML.
 *
 * Applied to every piece of model output and every stored field that reaches
 * the HTML part. The body is not attacker-controlled in the usual sense — it
 * comes from the operator's own model — but it is not *authored* by a human
 * either, and a stray `<` would silently swallow the rest of the sentence.
 */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ESCAPES[character] ?? character);
}

/** Normalises CRLF and lone CR so paragraph splitting sees one line ending. */
function normaliseNewlines(value: string): string {
  return value.replace(/\r\n?/g, "\n");
}

/**
 * Plain text → HTML paragraphs.
 *
 * Blank lines separate paragraphs; single newlines become `<br />`, because in
 * a short email a line break is usually a signature or a list item and
 * collapsing it changes the shape of the message.
 */
export function textToHtml(text: string): string {
  const paragraphs = normaliseNewlines(text)
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 0)
    .map((paragraph) => `<p>${escapeHtml(paragraph).replace(/\n/g, "<br />")}</p>`);

  return paragraphs.join("\n");
}

/**
 * Wraps the paragraphs in a minimal document.
 *
 * `<html>` and `<body>` are present because some clients — Outlook in
 * particular — treat a bare fragment as a plain-text part and show the tags.
 */
export function wrapHtmlDocument(inner: string): string {
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    "</head>",
    "<body>",
    inner,
    "</body>",
    "</html>",
  ].join("\n");
}
