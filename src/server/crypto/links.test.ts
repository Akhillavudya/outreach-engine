import { randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import { uuidv7 } from "@/lib/uuid";

import {
  signLinkToken,
  trackingPixelUrl,
  unsubscribeUrl,
  verifyLinkToken,
} from "./links";

const KEY = randomBytes(32);
const OTHER_KEY = randomBytes(32);

const claims = () => ({
  workspaceId: uuidv7(),
  leadId: uuidv7(),
  messageId: uuidv7(),
});

describe("signLinkToken / verifyLinkToken", () => {
  it("round-trips every claim", () => {
    const input = claims();
    const result = verifyLinkToken(
      "unsubscribe",
      signLinkToken("unsubscribe", input, KEY),
      KEY,
    );

    expect(result).toEqual({ ok: true, claims: input });
  });

  it("round-trips without a message id", () => {
    const input = { workspaceId: uuidv7(), leadId: uuidv7() };
    const result = verifyLinkToken("open", signLinkToken("open", input, KEY), KEY);

    expect(result).toEqual({ ok: true, claims: input });
  });

  it("treats an explicit undefined message id as absent", () => {
    const input = { workspaceId: uuidv7(), leadId: uuidv7(), messageId: undefined };
    const result = verifyLinkToken(
      "unsubscribe",
      signLinkToken("unsubscribe", input, KEY),
      KEY,
    );

    expect(result).toEqual({
      ok: true,
      claims: { workspaceId: input.workspaceId, leadId: input.leadId },
    });
  });

  it("rejects a token signed with another key", () => {
    const token = signLinkToken("unsubscribe", claims(), OTHER_KEY);
    expect(verifyLinkToken("unsubscribe", token, KEY)).toEqual({
      ok: false,
      reason: "bad_signature",
    });
  });

  it("rejects a tracking token replayed at the unsubscribe endpoint", () => {
    // Otherwise anyone who received a tracked email could suppress the
    // recipient by rewriting one path segment.
    const token = signLinkToken("open", claims(), KEY);
    expect(verifyLinkToken("unsubscribe", token, KEY)).toEqual({
      ok: false,
      reason: "wrong_purpose",
    });
  });

  it("rejects an edited payload", () => {
    const token = signLinkToken("unsubscribe", claims(), KEY);
    const [payload, signature] = token.split(".") as [string, string];
    const tampered = `${payload.slice(0, -1)}${payload.endsWith("A") ? "B" : "A"}.${signature}`;

    expect(verifyLinkToken("unsubscribe", tampered, KEY).ok).toBe(false);
  });

  it("rejects a substituted lead id", () => {
    const original = claims();
    const forged = signLinkToken(
      "unsubscribe",
      { ...original, leadId: uuidv7() },
      OTHER_KEY,
    );

    expect(verifyLinkToken("unsubscribe", forged, KEY).ok).toBe(false);
  });

  it("rejects malformed input without throwing", () => {
    for (const bad of ["", ".", "abc", "no-dot-here", "~~~.~~~", "a.b.c"]) {
      expect(() => verifyLinkToken("unsubscribe", bad, KEY)).not.toThrow();
      expect(verifyLinkToken("unsubscribe", bad, KEY).ok).toBe(false);
    }
  });

  it("does not leak the ids in readable form", () => {
    const input = claims();
    const token = signLinkToken("unsubscribe", input, KEY);

    expect(token).not.toContain(input.leadId);
    expect(token).not.toContain(input.workspaceId);
  });

  it("refuses to sign a non-uuid", () => {
    expect(() =>
      signLinkToken("unsubscribe", { workspaceId: "not-a-uuid", leadId: uuidv7() }, KEY),
    ).toThrow(/not a uuid/);
  });

  it("is stable — the same claims and key give the same token", () => {
    // Not a security property; it is what lets a resend carry the same link
    // and what makes the URL safe to store in a rendered body.
    const input = claims();
    expect(signLinkToken("unsubscribe", input, KEY)).toBe(
      signLinkToken("unsubscribe", input, KEY),
    );
  });
});

describe("urls", () => {
  it("builds an absolute unsubscribe url under /api/u/", () => {
    const url = unsubscribeUrl("https://app.example.com", claims(), KEY);
    expect(url.startsWith("https://app.example.com/api/u/")).toBe(true);
  });

  it("builds a pixel url ending in .gif", () => {
    const url = trackingPixelUrl("https://app.example.com/", claims(), KEY);
    expect(url.startsWith("https://app.example.com/api/t/")).toBe(true);
    expect(url.endsWith(".gif")).toBe(true);
  });

  it("keeps the token verifiable after the .gif suffix is stripped", () => {
    const input = claims();
    const url = trackingPixelUrl("https://app.example.com", input, KEY);
    const token = url.split("/api/t/")[1]?.replace(/\.gif$/, "") ?? "";

    expect(verifyLinkToken("open", token, KEY)).toEqual({ ok: true, claims: input });
  });
});
