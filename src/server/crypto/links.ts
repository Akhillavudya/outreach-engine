import { createHmac, timingSafeEqual } from "node:crypto";

import { serverEnv } from "@/env";

/**
 * Signed tokens for the two endpoints an email links back to — `PLAN.md` §3.2:
 * "Unsubscribe link in every outbound email, HMAC-signed token, one-click, no
 * login" — and §8 Phase 5's tracking pixel.
 *
 * Design constraints these tokens have to satisfy at once:
 *
 *  - **No login, no session.** The recipient is not a user of this system and
 *    never will be. The token *is* the authorisation.
 *  - **No database lookup to validate.** A token that had to be stored would
 *    need a row per sent email that can never be deleted, and §3.2's purge
 *    would then have to reach into it. The signature carries the authority
 *    instead, so nothing is stored.
 *  - **No expiry.** An unsubscribe link in a mail from two years ago must still
 *    work — an expired one is a complaint. Same for the pixel: a mail read late
 *    is still a read.
 *  - **Opaque.** The ids inside are internal, so they are packed rather than
 *    spelled out, and the signature makes them unguessable in either direction.
 *
 * The token is `<payload>.<signature>`, both base64url, where the payload packs
 * a purpose code and up to three uuids at 22 characters each rather than 36.
 */

/**
 * Purposes that identify **a recipient**: workspace + lead, and optionally the
 * message that carried the link.
 */
export type LinkPurpose = "unsubscribe" | "open" | "booking";

/**
 * Purposes that identify **a workspace only**.
 *
 * `calcom_webhook` is the token in the Cal.com webhook URL. The receiver runs
 * with no session — Cal.com's servers are the caller — so the tenant has to
 * travel in the URL, and it must not be guessable or one workspace could post
 * bookings into another's data. There is no lead in it because the booking that
 * arrives has not been matched to one yet; that happens after the payload is
 * read.
 */
export type WorkspacePurpose = "calcom_webhook";

/** One character in every URL sent, so it is a code rather than the word. */
const PURPOSE_CODE: Record<LinkPurpose | WorkspacePurpose, string> = {
  unsubscribe: "u",
  open: "o",
  booking: "b",
  calcom_webhook: "w",
};

/**
 * 128 bits of the HMAC.
 *
 * Truncation is standard practice (RFC 2104 §5) and 128 bits is far beyond
 * forgeable; the alternative is 43 more characters in a URL that already has to
 * survive being wrapped by a mail client.
 */
const SIGNATURE_BYTES = 16;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface LinkClaims {
  workspaceId: string;
  leadId: string;
  /**
   * The message that carried the link. Optional because a token may be minted
   * for a lead before a message exists; when present, it is what lets an
   * unsubscribe be attributed to the email that caused it.
   */
  messageId?: string | undefined;
}

export type VerifyFailure =
  "malformed" | "bad_signature" | "wrong_purpose" | "bad_claims";

export type VerifyResult =
  { ok: true; claims: LinkClaims } | { ok: false; reason: VerifyFailure };

function secret(): Buffer {
  return Buffer.from(serverEnv().UNSUBSCRIBE_SECRET, "utf8");
}

/** uuid → 22 base64url characters. Reversible, and 14 characters shorter. */
function packUuid(id: string): string {
  if (!UUID_RE.test(id)) throw new Error(`not a uuid: ${id}`);
  return Buffer.from(id.replace(/-/g, ""), "hex").toString("base64url");
}

function unpackUuid(packed: string): string | null {
  const bytes = Buffer.from(packed, "base64url");
  if (bytes.length !== 16) return null;
  const hex = bytes.toString("hex");
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  return UUID_RE.test(id) ? id : null;
}

function sign(payload: string, key: Buffer): string {
  return createHmac("sha256", key)
    .update(payload, "utf8")
    .digest()
    .subarray(0, SIGNATURE_BYTES)
    .toString("base64url");
}

/**
 * Mints a token for one recipient and one purpose.
 *
 * @param key Raw HMAC key. Defaults to `UNSUBSCRIBE_SECRET`.
 */
export function signLinkToken(
  purpose: LinkPurpose,
  claims: LinkClaims,
  key: Buffer = secret(),
): string {
  const parts = [
    PURPOSE_CODE[purpose],
    packUuid(claims.workspaceId),
    packUuid(claims.leadId),
  ];
  if (claims.messageId) parts.push(packUuid(claims.messageId));

  const payload = parts.join("~");
  return `${payload}.${sign(payload, key)}`;
}

/**
 * Checks a token and returns what it claims.
 *
 * The purpose is part of the signed payload *and* is checked against the
 * caller's expectation, so a tracking-pixel token cannot be replayed against
 * the unsubscribe endpoint to suppress someone who never asked.
 *
 * Never throws: this parses input that arrives from the open internet, and a
 * malformed token is an ordinary Tuesday, not an exception.
 */
export function verifyLinkToken(
  purpose: LinkPurpose,
  token: string,
  key: Buffer = secret(),
): VerifyResult {
  const separator = token.lastIndexOf(".");
  if (separator <= 0) return { ok: false, reason: "malformed" };

  const payload = token.slice(0, separator);
  const provided = Buffer.from(token.slice(separator + 1), "base64url");
  const expected = Buffer.from(sign(payload, key), "base64url");

  // Length-check first: timingSafeEqual throws on a length mismatch, and a
  // forged token of the wrong length is exactly what would arrive.
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return { ok: false, reason: "bad_signature" };
  }

  const parts = payload.split("~");
  const [code, workspacePart, leadPart, messagePart] = parts;

  if (parts.length < 3 || parts.length > 4 || !workspacePart || !leadPart) {
    return { ok: false, reason: "malformed" };
  }
  if (code !== PURPOSE_CODE[purpose]) return { ok: false, reason: "wrong_purpose" };

  const workspaceId = unpackUuid(workspacePart);
  const leadId = unpackUuid(leadPart);
  const messageId = messagePart ? unpackUuid(messagePart) : undefined;

  // A signature that verified but whose payload will not unpack means the key
  // signed something this version does not understand. Refuse rather than guess.
  if (!workspaceId || !leadId || (messagePart && !messageId)) {
    return { ok: false, reason: "bad_claims" };
  }

  return {
    ok: true,
    claims: { workspaceId, leadId, ...(messageId ? { messageId } : {}) },
  };
}

/**
 * Mints a token that names a workspace and nothing else.
 *
 * Arity is what keeps the two families apart: a workspace token has two payload
 * parts and {@link verifyLinkToken} requires three or four, so neither can be
 * replayed as the other even before the purpose code is compared.
 */
export function signWorkspaceToken(
  purpose: WorkspacePurpose,
  workspaceId: string,
  key: Buffer = secret(),
): string {
  const payload = [PURPOSE_CODE[purpose], packUuid(workspaceId)].join("~");
  return `${payload}.${sign(payload, key)}`;
}

export type WorkspaceVerifyResult =
  { ok: true; workspaceId: string } | { ok: false; reason: VerifyFailure };

/** The workspace-only counterpart of {@link verifyLinkToken}. Never throws. */
export function verifyWorkspaceToken(
  purpose: WorkspacePurpose,
  token: string,
  key: Buffer = secret(),
): WorkspaceVerifyResult {
  const separator = token.lastIndexOf(".");
  if (separator <= 0) return { ok: false, reason: "malformed" };

  const payload = token.slice(0, separator);
  const provided = Buffer.from(token.slice(separator + 1), "base64url");
  const expected = Buffer.from(sign(payload, key), "base64url");

  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return { ok: false, reason: "bad_signature" };
  }

  const parts = payload.split("~");
  const [code, workspacePart] = parts;

  if (parts.length !== 2 || !workspacePart) return { ok: false, reason: "malformed" };
  if (code !== PURPOSE_CODE[purpose]) return { ok: false, reason: "wrong_purpose" };

  const workspaceId = unpackUuid(workspacePart);
  if (!workspaceId) return { ok: false, reason: "bad_claims" };

  return { ok: true, workspaceId };
}

/**
 * The absolute URL a recipient clicks to unsubscribe.
 *
 * Absolute because it is going into an email — a relative path resolves
 * against the mail client, which is nowhere.
 */
export function unsubscribeUrl(appUrl: string, claims: LinkClaims, key?: Buffer): string {
  return new URL(
    `/api/u/${signLinkToken("unsubscribe", claims, key)}`,
    appUrl,
  ).toString();
}

/** The pixel URL. Only ever embedded when the campaign opted into tracking. */
export function trackingPixelUrl(
  appUrl: string,
  claims: LinkClaims,
  key?: Buffer,
): string {
  return new URL(`/api/t/${signLinkToken("open", claims, key)}.gif`, appUrl).toString();
}

/**
 * The URL the operator pastes into Cal.com's webhook settings — §8 Phase 8.
 *
 * Shown on the settings screen with a copy button. It is a credential in URL
 * form: anyone holding it can post signed bookings into this workspace, which
 * is why the Cal.com signature is checked as well and neither alone is trusted.
 */
export function calcomWebhookUrl(
  appUrl: string,
  workspaceId: string,
  key?: Buffer,
): string {
  return new URL(
    `/api/webhooks/calcom/${signWorkspaceToken("calcom_webhook", workspaceId, key)}`,
    appUrl,
  ).toString();
}
