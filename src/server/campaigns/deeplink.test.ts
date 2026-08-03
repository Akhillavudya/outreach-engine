import { describe, expect, it } from "vitest";

import { linkedinDeepLink, normalisePhone, whatsappDeepLink } from "./deeplink";

describe("linkedinDeepLink", () => {
  it("returns the stored URL verbatim", () => {
    // §3.1: the operator opens it in their own browser. The app never fetches
    // it and never rewrites it into a messaging route.
    const url = "https://www.linkedin.com/in/priya-nair/";
    expect(linkedinDeepLink(url)).toEqual({ ok: true, url });
  });

  it("explains a missing URL rather than hiding the task", () => {
    const link = linkedinDeepLink(null);
    expect(link.ok).toBe(false);
    if (!link.ok) expect(link.reason).toContain("no LinkedIn URL");
  });

  it("refuses a non-http scheme", () => {
    // The value lands in an `href`; a stored `javascript:` URL would otherwise
    // be a script the operator runs by clicking their own task list.
    expect(linkedinDeepLink("javascript:alert(1)").ok).toBe(false);
  });
});

describe("normalisePhone", () => {
  it("strips punctuation and the plus", () => {
    expect(normalisePhone("+91 98765 43210")).toBe("919876543210");
  });

  it("strips the 00 international prefix", () => {
    expect(normalisePhone("0091-98765-43210")).toBe("919876543210");
  });

  it("rejects a number too short to carry a country code", () => {
    // Linking to a local number would open a chat with whoever holds it in the
    // operator's own country code.
    expect(normalisePhone("555 1234")).toBeNull();
  });

  it("rejects a number longer than E.164 allows", () => {
    expect(normalisePhone("1234567890123456")).toBeNull();
  });

  it("returns null for nothing", () => {
    expect(normalisePhone(null)).toBeNull();
    expect(normalisePhone("")).toBeNull();
  });
});

describe("whatsappDeepLink", () => {
  it("builds a click-to-chat link with the message pre-filled", () => {
    expect(whatsappDeepLink("+91 98765 43210", "Hi Priya — quick question.")).toEqual({
      ok: true,
      url: "https://wa.me/919876543210?text=Hi%20Priya%20%E2%80%94%20quick%20question.",
    });
  });

  it("omits the query when there is no message", () => {
    expect(whatsappDeepLink("+919876543210", "   ")).toEqual({
      ok: true,
      url: "https://wa.me/919876543210",
    });
  });

  it("distinguishes a missing number from an unusable one", () => {
    const missing = whatsappDeepLink(null, "hi");
    const local = whatsappDeepLink("555 1234", "hi");

    expect(missing.ok).toBe(false);
    expect(local.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toContain("no phone number");
    if (!local.ok) expect(local.reason).toContain("country code");
  });
});
