import { randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import { CryptoError, open, openOptional, seal, sealOptional } from "./aes";

const KEY = randomBytes(32);
const OTHER_KEY = randomBytes(32);
const AAD = "mailbox:0197f0e1-0000-7000-8000-000000000001:refresh";

describe("seal / open", () => {
  it("round-trips a value", () => {
    const secret = "1//0gLd_refresh_token_value";
    expect(open(seal(secret, AAD, KEY), AAD, KEY)).toBe(secret);
  });

  it("round-trips unicode and empty strings", () => {
    for (const value of ["", "  ", "पासवर्ड", "🔐 token"]) {
      expect(open(seal(value, AAD, KEY), AAD, KEY)).toBe(value);
    }
  });

  it("produces a different envelope every time", () => {
    // A deterministic ciphertext would leak that two mailboxes share a token,
    // and reusing a GCM nonce under one key is a total break of the mode.
    const envelopes = new Set(
      Array.from({ length: 50 }, () => seal("same value", AAD, KEY)),
    );
    expect(envelopes.size).toBe(50);
  });

  it("does not contain the plaintext", () => {
    expect(seal("look-for-me", AAD, KEY)).not.toContain("look-for-me");
  });

  it("refuses a value sealed under a different key", () => {
    const envelope = seal("token", AAD, KEY);
    expect(() => open(envelope, AAD, OTHER_KEY)).toThrow(
      expect.objectContaining({ kind: "auth_failed" }),
    );
  });

  it("refuses a value sealed for a different purpose", () => {
    // The point of the AAD: a refresh token copied into the access-token
    // column is caught here rather than sent to Google.
    const envelope = seal("token", "mailbox:abc:refresh", KEY);
    expect(() => open(envelope, "mailbox:abc:access", KEY)).toThrow(
      expect.objectContaining({ kind: "auth_failed" }),
    );
  });

  it("refuses a value sealed for a different mailbox", () => {
    const envelope = seal("token", "mailbox:one:refresh", KEY);
    expect(() => open(envelope, "mailbox:two:refresh", KEY)).toThrow(CryptoError);
  });

  it("detects a tampered ciphertext", () => {
    const [version, iv, tag, ciphertext] = seal("token", AAD, KEY).split(".") as [
      string,
      string,
      string,
      string,
    ];
    const flipped = Buffer.from(ciphertext, "base64url");
    flipped[0] = (flipped[0] ?? 0) ^ 0x01;

    expect(() =>
      open([version, iv, tag, flipped.toString("base64url")].join("."), AAD, KEY),
    ).toThrow(expect.objectContaining({ kind: "auth_failed" }));
  });

  it("detects a tampered tag", () => {
    const [version, iv, , ciphertext] = seal("token", AAD, KEY).split(".") as [
      string,
      string,
      string,
      string,
    ];
    const forged = randomBytes(16).toString("base64url");
    expect(() => open([version, iv, forged, ciphertext].join("."), AAD, KEY)).toThrow(
      expect.objectContaining({ kind: "auth_failed" }),
    );
  });

  it("rejects a malformed envelope", () => {
    for (const bad of ["", "nonsense", "v1.only.three", "v1.a.b.c.d"]) {
      expect(() => open(bad, AAD, KEY)).toThrow(
        expect.objectContaining({ kind: "bad_envelope" }),
      );
    }
  });

  it("rejects an envelope with a wrong-sized nonce", () => {
    const short = randomBytes(8).toString("base64url");
    const tag = randomBytes(16).toString("base64url");
    expect(() => open(`v1.${short}.${tag}.AAAA`, AAD, KEY)).toThrow(
      expect.objectContaining({ kind: "bad_envelope" }),
    );
  });

  it("names an unknown version rather than failing on the tag", () => {
    const envelope = seal("token", AAD, KEY).replace(/^v1\./, "v2.");
    expect(() => open(envelope, AAD, KEY)).toThrow(
      expect.objectContaining({ kind: "unsupported_version" }),
    );
  });

  it("rejects a key that is not 32 bytes", () => {
    expect(() => seal("token", AAD, randomBytes(16))).toThrow();
  });
});

describe("sealOptional / openOptional", () => {
  it("passes null and empty through untouched", () => {
    expect(sealOptional(null, AAD, KEY)).toBeNull();
    expect(sealOptional(undefined, AAD, KEY)).toBeNull();
    expect(sealOptional("", AAD, KEY)).toBeNull();
    expect(openOptional(null, AAD, KEY)).toBeNull();
    expect(openOptional(undefined, AAD, KEY)).toBeNull();
    expect(openOptional("", AAD, KEY)).toBeNull();
  });

  it("round-trips a present value", () => {
    const sealed = sealOptional("token", AAD, KEY);
    expect(openOptional(sealed, AAD, KEY)).toBe("token");
  });
});
