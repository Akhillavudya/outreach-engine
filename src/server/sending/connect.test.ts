import { describe, expect, it } from "vitest";

import { createOAuthState, STATE_COOKIE_PATH, stateMatches } from "./connect";

/**
 * The state value is the only thing standing between the mailbox connect flow
 * and a CSRF that attaches an attacker's Gmail account to the operator's
 * workspace — from which every subsequent cold email would be sent.
 */

describe("createOAuthState", () => {
  it("is url-safe", () => {
    expect(createOAuthState()).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("carries 128 bits", () => {
    // 16 bytes base64url — enough that guessing is not a strategy.
    expect(Buffer.from(createOAuthState(), "base64url")).toHaveLength(16);
  });

  it("does not repeat", () => {
    const values = new Set(Array.from({ length: 500 }, createOAuthState));
    expect(values.size).toBe(500);
  });
});

describe("stateMatches", () => {
  it("accepts an exact match", () => {
    const state = createOAuthState();
    expect(stateMatches(state, state)).toBe(true);
  });

  it("rejects a different value of the same length", () => {
    expect(stateMatches("a".repeat(22), "b".repeat(22))).toBe(false);
  });

  it("rejects a different length without throwing", () => {
    // `timingSafeEqual` throws on unequal lengths, and a forged state of the
    // wrong length is exactly what would arrive.
    expect(stateMatches("short", "considerably-longer")).toBe(false);
  });

  it("rejects a missing cookie", () => {
    // The ten-minute cookie expired, or a callback was replayed after the flow
    // completed and deleted it.
    expect(stateMatches(undefined, createOAuthState())).toBe(false);
  });

  it("rejects a missing state parameter", () => {
    expect(stateMatches(createOAuthState(), null)).toBe(false);
  });

  it("rejects when both are absent, rather than matching two empty values", () => {
    expect(stateMatches(undefined, null)).toBe(false);
    expect(stateMatches("", "")).toBe(false);
  });
});

describe("STATE_COOKIE_PATH", () => {
  it("covers the callback route", () => {
    // If these drift apart the cookie is never sent back and every connect
    // attempt fails with `state_mismatch` — silently, and only in production.
    expect("/api/mailboxes/google/callback".startsWith(STATE_COOKIE_PATH)).toBe(true);
  });
});
