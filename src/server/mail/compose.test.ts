import { describe, expect, it } from "vitest";

import { escapeHtml, textToHtml } from "./body";
import { composeEmail, type ComposeInput } from "./compose";
import { FooterError, renderFooter, unsubscribeHeaders } from "./footer";
import { decodeMimeMessage } from "./mime";
import { injectTrackingPixel, TRANSPARENT_GIF } from "./tracking";

const UNSUBSCRIBE = "https://app.example.com/api/u/token.sig";

const input: ComposeInput = {
  from: { email: "ops@example.com", name: "Priya Raman" },
  to: { email: "lead@acme.test", name: "Sam Fisher" },
  subject: "your checkout flow",
  body: "Hi Sam,\n\nNoticed Acme ships to 40 countries but only takes cards.\n\nWorth a look?",
  postalAddress: "12 MG Road\nBengaluru 560001\nIndia",
  unsubscribeUrl: UNSUBSCRIBE,
  date: new Date("2026-08-03T09:30:00Z"),
};

function parts(overrides: Partial<ComposeInput> = {}) {
  const composed = composeEmail({ ...input, ...overrides });
  return { composed, wire: decodeMimeMessage(composed.raw) };
}

describe("escapeHtml / textToHtml", () => {
  it("escapes the characters that would break out of text", () => {
    expect(escapeHtml(`<a href="x">&'`)).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&#39;");
  });

  it("splits blank-line-separated paragraphs", () => {
    expect(textToHtml("one\n\ntwo")).toBe("<p>one</p>\n<p>two</p>");
  });

  it("keeps single newlines as line breaks", () => {
    // A lone newline in a short email is a signature line, not filler.
    expect(textToHtml("Thanks,\nPriya")).toBe("<p>Thanks,<br />Priya</p>");
  });

  it("normalises CRLF and drops empty paragraphs", () => {
    expect(textToHtml("a\r\n\r\n\r\n\r\nb")).toBe("<p>a</p>\n<p>b</p>");
  });

  it("escapes inside paragraphs", () => {
    expect(textToHtml("5 < 6")).toBe("<p>5 &lt; 6</p>");
  });
});

describe("renderFooter", () => {
  it("refuses to render without a postal address", () => {
    // §3.2 makes the address mandatory, so this is a refusal to send, not a
    // footer that quietly omits it.
    for (const missing of [null, undefined, "", "   "]) {
      expect(() =>
        renderFooter({ postalAddress: missing as string, unsubscribeUrl: UNSUBSCRIBE }),
      ).toThrow(FooterError);
    }
  });

  it("puts the address on one line and links the unsubscribe", () => {
    const footer = renderFooter({
      postalAddress: "12 MG Road\nBengaluru 560001\nIndia",
      unsubscribeUrl: UNSUBSCRIBE,
      senderName: "Priya Raman",
    });

    expect(footer.text).toContain("Priya Raman, 12 MG Road, Bengaluru 560001, India");
    expect(footer.text).toContain(`Unsubscribe: ${UNSUBSCRIBE}`);
    expect(footer.text.startsWith("-- \n")).toBe(true);
    expect(footer.html).toContain(`<a href="${UNSUBSCRIBE}">Unsubscribe</a>`);
  });

  it("escapes the address in the html part", () => {
    const footer = renderFooter({
      postalAddress: "Acme <Ltd>",
      unsubscribeUrl: UNSUBSCRIBE,
    });
    expect(footer.html).toContain("Acme &lt;Ltd&gt;");
  });
});

describe("unsubscribeHeaders", () => {
  it("emits one-click alongside the url, never alone", () => {
    const headers = unsubscribeHeaders(UNSUBSCRIBE);
    expect(headers["List-Unsubscribe"]).toBe(`<${UNSUBSCRIBE}>`);
    expect(headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
  });
});

describe("injectTrackingPixel", () => {
  it("returns the html untouched when tracking is off", () => {
    // §3.2: opt-in per campaign, defaults off.
    const html = "<html><body><p>hi</p></body></html>";
    expect(injectTrackingPixel(html, null)).toBe(html);
  });

  it("places the pixel just before </body>", () => {
    const result = injectTrackingPixel(
      "<html><body><p>hi</p></body></html>",
      "https://p/t",
    );
    expect(result.indexOf("<img")).toBeLessThan(result.indexOf("</body>"));
    expect(result).toContain('width="1"');
    expect(result).toContain('aria-hidden="true"');
    expect(result).toContain('alt=""');
  });

  it("appends when there is no body tag", () => {
    expect(injectTrackingPixel("<p>hi</p>", "https://p/t")).toContain("<img");
  });

  it("escapes the url", () => {
    expect(injectTrackingPixel("<p>x</p>", 'https://p/t?a="b')).toContain("&quot;b");
  });

  it("ships a structurally valid 1x1 gif", () => {
    expect(TRANSPARENT_GIF.subarray(0, 6).toString("ascii")).toBe("GIF89a");
    // Logical screen width and height, little-endian.
    expect(TRANSPARENT_GIF.readUInt16LE(6)).toBe(1);
    expect(TRANSPARENT_GIF.readUInt16LE(8)).toBe(1);
    // Graphic control extension, with the transparency flag set.
    expect(TRANSPARENT_GIF.subarray(19, 21)).toEqual(Buffer.from([0x21, 0xf9]));
    expect(TRANSPARENT_GIF[22]! & 0x01).toBe(1);
    // Trailer. A truncated gif renders as a broken image in some clients.
    expect(TRANSPARENT_GIF.at(-1)).toBe(0x3b);
    expect(TRANSPARENT_GIF.length).toBe(42);
  });
});

describe("composeEmail", () => {
  it("appends the footer to both bodies", () => {
    const { composed } = parts();

    expect(composed.text).toContain("Bengaluru 560001");
    expect(composed.text).toContain(`Unsubscribe: ${UNSUBSCRIBE}`);
    expect(composed.html).toContain("Unsubscribe</a>");
  });

  it("emits the List-Unsubscribe headers on the wire", () => {
    const { wire } = parts();

    expect(wire).toContain(`List-Unsubscribe: <${UNSUBSCRIBE}>`);
    expect(wire).toContain("List-Unsubscribe-Post: List-Unsubscribe=One-Click");
  });

  it("refuses to compose without a postal address", () => {
    expect(() => composeEmail({ ...input, postalAddress: "" })).toThrow(FooterError);
  });

  it("omits the pixel by default", () => {
    expect(parts().composed.html).not.toContain("<img");
  });

  it("includes the pixel only when a url is supplied", () => {
    const { composed } = parts({
      trackingPixelUrl: "https://app.example.com/api/t/x.gif",
    });
    expect(composed.html).toContain("api/t/x.gif");
  });

  it("wraps the html in a document so Outlook does not show the tags", () => {
    const { composed } = parts();
    expect(composed.html.startsWith("<!doctype html>")).toBe(true);
    expect(composed.html).toContain('<meta charset="utf-8" />');
  });

  it("carries threading headers when they are present", () => {
    const { wire } = parts({
      inReplyTo: "<first@example.com>",
      references: "<first@example.com>",
    });

    expect(wire).toContain("In-Reply-To: <first@example.com>");
    expect(wire).toContain("References: <first@example.com>");
  });

  it("omits threading headers on a first touch", () => {
    const { wire } = parts({ inReplyTo: null, references: null });
    expect(wire).not.toContain("In-Reply-To");
    expect(wire).not.toContain("References:");
  });

  it("does not leak markup from the body into the html", () => {
    const { composed } = parts({ body: "Hi <script>alert(1)</script>" });
    expect(composed.html).toContain("&lt;script&gt;");
    expect(composed.html).not.toContain("<script>");
  });

  it("preserves the plain body verbatim in the text part", () => {
    const { composed } = parts({ body: "Hi <script>alert(1)</script>" });
    expect(composed.text).toContain("Hi <script>alert(1)</script>");
  });
});
