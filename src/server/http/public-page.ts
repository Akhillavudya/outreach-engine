/**
 * The one page in this system a person who is not the operator ever sees.
 *
 * Rendered as a string rather than as a React route because it must not carry a
 * session, a layout, the nav, or a single kilobyte of the app bundle: the reader
 * is a prospect who wants to leave, on an unknown client, possibly inside a mail
 * app's embedded browser. Everything is inline and self-contained, so it renders
 * with no network beyond the one request that fetched it.
 *
 * Held to the same bar as the rest of the UI regardless: one `<h1>`, real
 * landmarks, WCAG 2.2 AA contrast in both colour schemes, a visible focus ring,
 * a ≥44px tap target and nothing that scrolls sideways at 320px.
 */

export interface PublicPageOptions {
  title: string;
  heading: string;
  /** Paragraphs of body copy. Escaped — pass plain text. */
  body: string[];
  /** An optional single-button POST form. */
  action?: {
    /** Form target. Same-origin path. */
    url: string;
    label: string;
    /** Hidden fields, e.g. RFC 8058's `List-Unsubscribe=One-Click`. */
    fields?: Record<string, string>;
  };
  /** Small print under the card, e.g. the sender's postal address. */
  footnote?: string | undefined;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const STYLES = `
:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--fg:#16181d;--muted:#585c66;
--line:#e2e4e9;--accent:#1a56db;--accent-fg:#fff;--ring:#1a56db}
@media (prefers-color-scheme:dark){:root{--bg:#0e1014;--card:#171a20;--fg:#f2f3f5;
--muted:#a3a8b4;--line:#2b2f38;--accent:#5b8def;--accent-fg:#0b0d11;--ring:#8fb3ff}}
*{box-sizing:border-box}
body{margin:0;padding:1.5rem;min-height:100vh;display:flex;align-items:center;
justify-content:center;background:var(--bg);color:var(--fg);
font:16px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{width:100%;max-width:32rem}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;
padding:clamp(1.25rem,5vw,2rem)}
h1{margin:0 0 .75rem;font-size:clamp(1.25rem,4vw,1.5rem);line-height:1.3}
p{margin:0 0 1rem;color:var(--muted);overflow-wrap:anywhere}
p:last-child{margin-bottom:0}
form{margin:1.5rem 0 0}
button{display:block;width:100%;min-height:44px;padding:.75rem 1.25rem;border:0;
border-radius:8px;background:var(--accent);color:var(--accent-fg);font:inherit;
font-weight:600;cursor:pointer}
button:hover{filter:brightness(1.08)}
button:focus-visible{outline:3px solid var(--ring);outline-offset:2px}
.footnote{margin:1.25rem 0 0;font-size:.8125rem;color:var(--muted);text-align:center;
white-space:pre-line}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
`.trim();

export function renderPublicPage(options: PublicPageOptions): string {
  const paragraphs = options.body
    .map((text) => `<p>${escapeHtml(text)}</p>`)
    .join("\n      ");

  const fields = Object.entries(options.action?.fields ?? {})
    .map(
      ([name, value]) =>
        `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}" />`,
    )
    .join("");

  const form = options.action
    ? `
      <form method="post" action="${escapeHtml(options.action.url)}">
        ${fields}
        <button type="submit">${escapeHtml(options.action.label)}</button>
      </form>`
    : "";

  const footnote = options.footnote
    ? `\n    <p class="footnote">${escapeHtml(options.footnote)}</p>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<!-- Keep this page out of search results and out of link previews. -->
<meta name="robots" content="noindex, nofollow" />
<meta name="referrer" content="no-referrer" />
<title>${escapeHtml(options.title)}</title>
<style>${STYLES}</style>
</head>
<body>
  <main>
    <div class="card">
      <h1>${escapeHtml(options.heading)}</h1>
      ${paragraphs}${form}
    </div>${footnote}
  </main>
</body>
</html>
`;
}

/**
 * Headers every public response carries.
 *
 * `no-store` because an unsubscribe page cached by a corporate proxy would be
 * served to the next person behind it, and because the pixel must not be
 * satisfied from a cache — a cached pixel is an open that never gets recorded.
 * The CSP is absolute: this page has no scripts and no external assets, so it
 * declares that it needs none and any injection has nothing to run.
 */
export const PUBLIC_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store, no-cache, must-revalidate, private",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
};

export function htmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: { ...PUBLIC_HEADERS, "Content-Type": "text/html; charset=utf-8" },
  });
}
