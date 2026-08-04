import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

import { serverEnv } from "@/env";

/**
 * Authenticated encryption for secrets at rest — `PLAN.md` §8 Phase 5:
 * "Gmail OAuth mailbox connect with encrypted token storage (AES-256-GCM, key
 * from env)."
 *
 * What is stored: a refresh token is a bearer credential for the operator's
 * real mailbox that does not expire. A database backup, a log line, or a
 * `select *` in a psql session are all places it must not appear in the clear.
 *
 * Two properties beyond confidentiality:
 *
 *  - **GCM, not CBC.** The tag proves the ciphertext was not altered. Without
 *    it, a tampered value decrypts to garbage that is then sent to Google as a
 *    credential, and the failure surfaces as a confusing 400 rather than as
 *    "this row was modified".
 *  - **Additional authenticated data.** Every call binds the ciphertext to a
 *    purpose string — `mailbox:<id>:refresh`. The AAD is not stored in the
 *    envelope; the opener supplies it. So a ciphertext copied from one column
 *    to another, or from one mailbox row to another, fails to open rather than
 *    silently authorising the wrong thing.
 */

/** Envelope version, so the format can change without guessing at old rows. */
const VERSION = "v1";

/** GCM's standard nonce length. 12 bytes is the size the mode is defined for. */
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

export type CryptoErrorKind =
  "bad_key" | "bad_envelope" | "unsupported_version" | "auth_failed";

export class CryptoError extends Error {
  constructor(
    message: string,
    readonly kind: CryptoErrorKind,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "CryptoError";
  }
}

/**
 * The key from `ENCRYPTION_KEY`.
 *
 * `src/env.ts` already refuses to boot on a key that is not 32 bytes, so the
 * check here is a second line rather than the first — it also covers a key
 * passed directly by a caller or a test.
 */
export function encryptionKey(): Buffer {
  return toKey(serverEnv().ENCRYPTION_KEY);
}

function toKey(base64: string): Buffer {
  const key = Buffer.from(base64, "base64");
  if (key.length !== KEY_BYTES) {
    throw new CryptoError(
      `ENCRYPTION_KEY must decode to ${KEY_BYTES} bytes, got ${key.length}.`,
      "bad_key",
    );
  }
  return key;
}

/**
 * Encrypts `plaintext`, binding the result to `aad`.
 *
 * @param aad The purpose this ciphertext is for, e.g. `mailbox:<id>:refresh`.
 *   {@link open} must be given the identical string. It is authenticated but
 *   not encrypted, and it is not stored — it is re-derived from the row being
 *   read, which is what makes a moved ciphertext detectable.
 * @param key Raw 32-byte key. Defaults to `ENCRYPTION_KEY`.
 * @returns `v1.<iv>.<tag>.<ciphertext>`, each part base64url.
 */
export function seal(
  plaintext: string,
  aad: string,
  key: Buffer = encryptionKey(),
): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));

  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();

  return [
    VERSION,
    iv.toString("base64url"),
    tag.toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

/**
 * Decrypts an envelope produced by {@link seal}.
 *
 * @throws {CryptoError} `auth_failed` if the ciphertext, the tag, or the AAD
 *   does not match — the three are indistinguishable by design, and all three
 *   mean the same thing: do not use this value.
 */
export function open(
  envelope: string,
  aad: string,
  key: Buffer = encryptionKey(),
): string {
  const parts = envelope.split(".");
  if (parts.length !== 4) {
    throw new CryptoError("Sealed value is not a v1 envelope.", "bad_envelope");
  }

  const [version, ivPart, tagPart, ctPart] = parts as [string, string, string, string];
  if (version !== VERSION) {
    throw new CryptoError(
      `Unknown envelope version "${version}".`,
      "unsupported_version",
    );
  }

  const iv = Buffer.from(ivPart, "base64url");
  const tag = Buffer.from(tagPart, "base64url");
  const ciphertext = Buffer.from(ctPart, "base64url");

  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new CryptoError("Sealed value has a malformed nonce or tag.", "bad_envelope");
  }

  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);

  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
      "utf8",
    );
  } catch (cause) {
    throw new CryptoError(
      "Sealed value failed authentication — it was encrypted with a different key, for a different purpose, or it has been altered.",
      "auth_failed",
      { cause },
    );
  }
}

/** `null` in, `null` out. Saves every caller an `if` around a nullable column. */
export function sealOptional(
  plaintext: string | null | undefined,
  aad: string,
  key?: Buffer,
): string | null {
  if (plaintext === null || plaintext === undefined || plaintext === "") return null;
  return seal(plaintext, aad, key);
}

export function openOptional(
  envelope: string | null | undefined,
  aad: string,
  key?: Buffer,
): string | null {
  if (envelope === null || envelope === undefined || envelope === "") return null;
  return open(envelope, aad, key);
}
