import { describe, expect, it } from "vitest";

import {
  escapeHtml,
  htmlResponse,
  PUBLIC_HEADERS,
  renderPublicPage,
} from "./public-page";

/**
 * This page renders values that came out of the database — a workspace name, a
 * postal address — into raw HTML with no framework escaping them on the way.
 * That makes escaping load-bearing rather than cosmetic, which is what most of
 * these tests are about.
 */

describe("escapeHtml", () => {
  it("escapes the five characters that can break out of markup", () => {
    expect(escapeHtml(`<>&"'`)).toBe("&lt;&gt;&amp;&quot;&#39;");
  });

  it("escapes the ampersand first, so entities are not double-decoded", () => {
    // "&lt;" must survive as literal text, not become a "<".
    expect(escapeHtml("&lt;script&gt;")).toBe("&amp;lt;script&amp;gt;");
  });
});

describe("renderPublicPage", () => {
  it("renders one h1, a lang attribute and a viewport", () => {
    const html = renderPublicPage({
      title: "Unsubscribe",
      heading: "Unsubscribe from these emails",
      body: ["First.", "Second."],
    });

    expect(html.match(/<h1>/g)).toHaveLength(1);
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('name="viewport"');
    expect(html).toContain("<p>First.</p>");
    expect(html).toContain("<p>Second.</p>");
  });

  it("keeps the page out of search results", () => {
    const html = renderPublicPage({ title: "t", heading: "h", body: [] });
    expect(html).toContain('content="noindex, nofollow"');
  });

  it("escapes body copy", () => {
    const html = renderPublicPage({
      title: "t",
      heading: "h",
      body: ["<script>alert(1)</script>"],
    });

    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;");
  });

  it("escapes the heading and the title", () => {
    const html = renderPublicPage({
      title: `</title><script>x</script>`,
      heading: `</h1><img onerror=x>`,
      body: [],
    });

    expect(html).not.toContain("<script>x</script>");
    expect(html).not.toContain("<img onerror");
  });

  it("escapes the footnote, which carries an operator-supplied postal address", () => {
    const html = renderPublicPage({
      title: "t",
      heading: "h",
      body: [],
      footnote: `Acme <b>Ltd</b>`,
    });

    expect(html).toContain("Acme &lt;b&gt;Ltd&lt;/b&gt;");
  });

  it("omits the form when there is no action", () => {
    const html = renderPublicPage({ title: "t", heading: "h", body: [] });
    expect(html).not.toContain("<form");
  });

  it("renders a POST form with hidden fields", () => {
    const html = renderPublicPage({
      title: "t",
      heading: "h",
      body: [],
      action: {
        url: "/api/u/abc.def",
        label: "Confirm unsubscribe",
        fields: { "List-Unsubscribe": "One-Click" },
      },
    });

    expect(html).toContain('<form method="post" action="/api/u/abc.def">');
    expect(html).toContain('name="List-Unsubscribe"');
    expect(html).toContain('value="One-Click"');
    expect(html).toContain('<button type="submit">Confirm unsubscribe</button>');
  });

  it("escapes the form action, so a token cannot close the attribute", () => {
    const html = renderPublicPage({
      title: "t",
      heading: "h",
      body: [],
      action: { url: `/api/u/x"><script>y</script>`, label: "Go" },
    });

    expect(html).not.toContain("<script>y</script>");
    expect(html).toContain("&quot;&gt;");
  });

  it("honours reduced motion and both colour schemes", () => {
    const html = renderPublicPage({ title: "t", heading: "h", body: [] });

    expect(html).toContain("prefers-reduced-motion:reduce");
    expect(html).toContain("prefers-color-scheme:dark");
  });

  it("gives the button a 44px minimum tap target and a visible focus ring", () => {
    const html = renderPublicPage({ title: "t", heading: "h", body: [] });

    expect(html).toContain("min-height:44px");
    expect(html).toContain("button:focus-visible");
  });
});

describe("htmlResponse", () => {
  it("is uncacheable and locked down", async () => {
    const response = htmlResponse(
      renderPublicPage({ title: "t", heading: "h", body: [] }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await response.text()).toContain("<h1>h</h1>");
  });

  it("carries a CSP that permits no scripts at all", () => {
    const csp = PUBLIC_HEADERS["Content-Security-Policy"] ?? "";

    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toContain("script-src");
    expect(csp).toContain("form-action 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it("passes a status through", () => {
    expect(htmlResponse("<p>no</p>", 400).status).toBe(400);
  });
});
