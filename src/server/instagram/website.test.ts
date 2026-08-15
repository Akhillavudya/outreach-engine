import { describe, expect, it } from "vitest";

import { classify, normaliseUrl, type ProbeOutcome } from "./website";

/**
 * Every judgement the web column makes, asserted here rather than discovered in
 * production. The 403 case is the one that matters most: getting it wrong puts a
 * healthy business at the top of a list headed "their website is broken".
 */

function outcome(over: Partial<ProbeOutcome> = {}): ProbeOutcome {
  return {
    statusCode: 200,
    finalUrl: "https://example.com/",
    bodySample: "<html><title>welcome</title></html>",
    transportError: null,
    ...over,
  };
}

const URL = "https://example.com/";

describe("classify", () => {
  it("reports no site when the bio carried no link", () => {
    expect(classify(null, null)).toEqual({ status: "none", statusCode: null });
    expect(classify("", outcome())).toEqual({ status: "none", statusCode: null });
    expect(classify("   ", outcome())).toEqual({ status: "none", statusCode: null });
  });

  it("reports unknown when there is a link but no probe yet", () => {
    expect(classify(URL, null)).toEqual({ status: "unknown", statusCode: null });
  });

  it("reports live for a plain 200", () => {
    expect(classify(URL, outcome())).toEqual({ status: "live", statusCode: 200 });
  });

  describe("dead", () => {
    it("when the request never completed", () => {
      const result = classify(URL, outcome({ transportError: "getaddrinfo ENOTFOUND" }));
      expect(result).toEqual({ status: "dead", statusCode: null });
    });

    it("on 404", () => {
      expect(classify(URL, outcome({ statusCode: 404 }))).toEqual({
        status: "dead",
        statusCode: 404,
      });
    });

    it("on 500", () => {
      expect(classify(URL, outcome({ statusCode: 500 }))).toEqual({
        status: "dead",
        statusCode: 500,
      });
    });
  });

  describe("treats a refused bot as live, not dead", () => {
    // A server that says "no" is a server that is running. Cloudflare returns
    // 403 to unknown user agents in front of healthy sites constantly.
    it.each([401, 403, 405, 429])("status %i", (statusCode) => {
      expect(classify(URL, outcome({ statusCode }))).toEqual({
        status: "live",
        statusCode,
      });
    });
  });

  describe("parked", () => {
    it("when redirected to a known parking host", () => {
      const result = classify(
        URL,
        outcome({ finalUrl: "https://www.hugedomains.com/domain_profile.cfm?d=example" }),
      );
      expect(result).toEqual({ status: "parked", statusCode: 200 });
    });

    it("when the body is a registrar placeholder", () => {
      const result = classify(
        URL,
        outcome({ bodySample: "<h1>this domain is for sale</h1>" }),
      );
      expect(result).toEqual({ status: "parked", statusCode: 200 });
    });

    it("when the body says the site is still coming soon", () => {
      const result = classify(URL, outcome({ bodySample: "<title>coming soon</title>" }));
      expect(result).toEqual({ status: "parked", statusCode: 200 });
    });

    it("takes precedence over the status code", () => {
      // A parking page served with a 404 is still a parking page, and "parked"
      // is the more specific and more useful of the two answers.
      const result = classify(
        URL,
        outcome({ statusCode: 404, bodySample: "buy this domain" }),
      );
      expect(result.status).toBe("parked");
    });
  });
});

describe("normaliseUrl", () => {
  it("accepts a full URL", () => {
    expect(normaliseUrl("https://example.com/shop")).toBe("https://example.com/shop");
  });

  it("adds a scheme to a bare host, as bios write them", () => {
    expect(normaliseUrl("myshop.in")).toBe("https://myshop.in/");
  });

  it("rejects empty input", () => {
    expect(normaliseUrl(null)).toBeNull();
    expect(normaliseUrl("")).toBeNull();
    expect(normaliseUrl("   ")).toBeNull();
  });

  it("rejects non-web schemes", () => {
    expect(normaliseUrl("mailto:hi@example.com")).toBeNull();
    expect(normaliseUrl("tel:+919863012345")).toBeNull();
  });

  it("rejects a host with no dot", () => {
    expect(normaliseUrl("linkinbio")).toBeNull();
  });
});
