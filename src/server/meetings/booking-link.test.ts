import { describe, expect, it } from "vitest";

import { verifyLinkToken } from "@/server/crypto/links";

import { buildBookingLink, REF_PARAM } from "./booking-link";

const WORKSPACE = "00000000-0000-7000-8000-000000000001";
const LEAD = "00000000-0000-7000-8000-0000000000a2";

const LEAD_ROW = {
  id: LEAD,
  firstName: "Sam",
  lastName: "Patel",
  email: "sam@acme.com",
};

function build(overrides: Partial<Parameters<typeof buildBookingLink>[0]> = {}) {
  return buildBookingLink({
    bookingUrl: "https://cal.com/akhil/30min",
    workspaceId: WORKSPACE,
    lead: LEAD_ROW,
    ...overrides,
  });
}

describe("buildBookingLink", () => {
  it("prefills the prospect's name and address", () => {
    const url = new URL(build() ?? "");
    expect(url.searchParams.get("name")).toBe("Sam Patel");
    expect(url.searchParams.get("email")).toBe("sam@acme.com");
  });

  it("carries a token that verifies back to this workspace and lead", () => {
    // The whole reason the ref exists: an attendee who books from a personal
    // address still resolves to the right lead.
    const url = new URL(build() ?? "");
    const ref = url.searchParams.get(REF_PARAM);
    expect(ref).not.toBeNull();

    const verified = verifyLinkToken("booking", ref ?? "");
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.claims.workspaceId).toBe(WORKSPACE);
    expect(verified.claims.leadId).toBe(LEAD);
  });

  it("mints a different token per lead", () => {
    const first = new URL(build() ?? "").searchParams.get(REF_PARAM);
    const second = new URL(
      build({ lead: { ...LEAD_ROW, id: "00000000-0000-7000-8000-0000000000b3" } }) ?? "",
    ).searchParams.get(REF_PARAM);

    expect(first).not.toBe(second);
  });

  it("cannot be replayed against another purpose", () => {
    const ref = new URL(build() ?? "").searchParams.get(REF_PARAM) ?? "";
    expect(verifyLinkToken("unsubscribe", ref)).toEqual({
      ok: false,
      reason: "wrong_purpose",
    });
  });

  it("keeps query parameters the operator already put on their link", () => {
    const url = new URL(
      build({ bookingUrl: "https://cal.com/akhil/30min?month=2026-08" }) ?? "",
    );
    expect(url.searchParams.get("month")).toBe("2026-08");
    expect(url.searchParams.get(REF_PARAM)).not.toBeNull();
  });

  it("omits the name when there is none, rather than sending an empty one", () => {
    const url = new URL(
      build({ lead: { ...LEAD_ROW, firstName: null, lastName: null } }) ?? "",
    );
    expect(url.searchParams.has("name")).toBe(false);
    expect(url.searchParams.get("email")).toBe("sam@acme.com");
  });

  it("returns null when no booking link is configured", () => {
    // `message.render` turns this into an empty merge value rather than a
    // failed send — an operator who has not set the link yet gets an email
    // without one, not a paused campaign.
    expect(build({ bookingUrl: null })).toBeNull();
    expect(build({ bookingUrl: "   " })).toBeNull();
  });

  it("refuses a link that is not a URL, or not http(s)", () => {
    // This value goes out in an email under the operator's own name.
    expect(build({ bookingUrl: "cal.com/akhil" })).toBeNull();
    expect(build({ bookingUrl: "javascript:alert(1)" })).toBeNull();
    expect(build({ bookingUrl: "mailto:someone@example.com" })).toBeNull();
  });
});
