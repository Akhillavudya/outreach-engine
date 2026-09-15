import { clientEnv, serverEnv } from "@/env";
import {
  createGoogleOAuthClient,
  GoogleAuthError,
  type GoogleOAuthClient,
  type GoogleTokens,
} from "@/server/clients/google";
import { open, seal } from "@/server/crypto/aes";
import type { ScopedDb } from "@/server/db/scoped";
import type { TenantRow } from "@/server/db/tenancy";

/**
 * The mailbox credential lifecycle — `PLAN.md` §8 Phase 5: "Gmail OAuth mailbox
 * connect with encrypted token storage (AES-256-GCM, key from env)."
 *
 * Everything that reads or writes a token goes through this module, so there is
 * exactly one place where a plaintext credential exists in memory and exactly
 * one place that decides when to refresh.
 */

export type Mailbox = TenantRow<"mailboxes">;

/** The OAuth callback path. Must match the URI registered on the OAuth client. */
export const MAILBOX_CALLBACK_PATH = "/api/mailboxes/google/callback";

export class MailboxError extends Error {
  constructor(
    message: string,
    readonly kind: "not_configured" | "no_refresh_token" | "revoked" | "transient",
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "MailboxError";
  }
}

/**
 * The additional authenticated data a mailbox's tokens are sealed under.
 *
 * Binding to the row id and the column means a ciphertext lifted from one
 * mailbox and pasted into another — or from the refresh column into the access
 * column — fails to open instead of quietly authorising the wrong account.
 */
function aad(mailboxId: string, kind: "access" | "refresh"): string {
  return `mailbox:${mailboxId}:${kind}`;
}

export function redirectUri(): string {
  return new URL(MAILBOX_CALLBACK_PATH, clientEnv.NEXT_PUBLIC_APP_URL).toString();
}

/**
 * Builds the OAuth client from the environment.
 *
 * §2: the mailbox grant reuses the same Google OAuth client as login, requested
 * incrementally. The credentials are optional in `src/env.ts` so the app boots
 * without them, which is why this throws a named error rather than assuming.
 */
export function googleOAuth(
  overrides?: Partial<{ client: GoogleOAuthClient }>,
): GoogleOAuthClient {
  if (overrides?.client) return overrides.client;

  const env = serverEnv();
  if (!env.AUTH_GOOGLE_ID || !env.AUTH_GOOGLE_SECRET) {
    throw new MailboxError(
      "Google OAuth is not configured. Set AUTH_GOOGLE_ID and AUTH_GOOGLE_SECRET to connect a mailbox.",
      "not_configured",
    );
  }

  return createGoogleOAuthClient({
    clientId: env.AUTH_GOOGLE_ID,
    clientSecret: env.AUTH_GOOGLE_SECRET,
    redirectUri: redirectUri(),
  });
}

/**
 * Writes a token set onto a mailbox row, sealed.
 *
 * The refresh token is only overwritten when Google actually issued one.
 * Google omits it on every refresh, and writing that absence back would erase
 * the credential the mailbox depends on — which would present as "the mailbox
 * worked for an hour and then died".
 */
export async function storeTokens(
  data: ScopedDb,
  mailboxId: string,
  tokens: GoogleTokens,
): Promise<Mailbox | undefined> {
  return data.mailboxes.update(
    mailboxId,
    {
      encryptedAccessToken: seal(tokens.accessToken, aad(mailboxId, "access")),
      ...(tokens.refreshToken
        ? { encryptedRefreshToken: seal(tokens.refreshToken, aad(mailboxId, "refresh")) }
        : {}),
      tokenExpiresAt: tokens.expiresAt,
      // What Google *gave*, not what was asked for. A mailbox connected before
      // Phase 7 holds a send-only grant, and `mailbox.sync` skips it until the
      // operator reconnects — which the settings screen can only say if the
      // answer is recorded here. Refreshes echo the granted scope back, so this
      // stays current without a second call.
      ...(tokens.scope ? { grantedScopes: tokens.scope } : {}),
      status: "healthy",
      lastError: null,
    },
    "mailbox.tokens_stored",
  );
}

/**
 * Refresh this far before the token actually expires.
 *
 * A token that expires mid-send costs a 401, a refresh and a retry. Five
 * minutes is comfortably longer than any send takes and shorter than the hour
 * Google grants, so it never causes an extra refresh in practice.
 */
const REFRESH_SKEW_MS = 5 * 60 * 1_000;

export interface AccessTokenResult {
  accessToken: string;
  /** True when this call refreshed, so the caller can log it once. */
  refreshed: boolean;
}

/**
 * Returns a usable access token for a mailbox, refreshing if it is near expiry.
 *
 * @throws {MailboxError} `revoked` when Google rejects the refresh token. The
 *   mailbox is marked `disconnected` first, so the operator sees §7's "Gmail
 *   disconnected — reconnect to resume sending" rather than a silent stall.
 */
export async function accessTokenFor(
  data: ScopedDb,
  mailbox: Mailbox,
  options: { now?: Date; client?: GoogleOAuthClient } = {},
): Promise<AccessTokenResult> {
  const now = options.now ?? new Date();
  const expiresAt = mailbox.tokenExpiresAt;
  const stillValid =
    mailbox.encryptedAccessToken !== null &&
    expiresAt !== null &&
    expiresAt.getTime() - REFRESH_SKEW_MS > now.getTime();

  if (stillValid && mailbox.encryptedAccessToken) {
    return {
      accessToken: open(mailbox.encryptedAccessToken, aad(mailbox.id, "access")),
      refreshed: false,
    };
  }

  if (!mailbox.encryptedRefreshToken) {
    await markDisconnected(
      data,
      mailbox.id,
      "No refresh token is stored for this mailbox.",
    );
    throw new MailboxError(
      "This mailbox has no refresh token — reconnect it to resume sending.",
      "no_refresh_token",
    );
  }

  const refreshToken = open(mailbox.encryptedRefreshToken, aad(mailbox.id, "refresh"));

  try {
    const tokens = await googleOAuth(
      options.client ? { client: options.client } : undefined,
    ).refresh(refreshToken);
    await storeTokens(data, mailbox.id, tokens);
    return { accessToken: tokens.accessToken, refreshed: true };
  } catch (cause) {
    if (cause instanceof GoogleAuthError && cause.needsReconnect) {
      await markDisconnected(data, mailbox.id, cause.message);
      throw new MailboxError(cause.message, "revoked", { cause });
    }

    // Transient: Google was unreachable or rate-limiting. The mailbox is
    // degraded, not disconnected — nothing about the grant has changed, and
    // marking it disconnected would prompt an unnecessary reconnect.
    await markDegraded(
      data,
      mailbox.id,
      cause instanceof Error ? cause.message : String(cause),
    );
    throw new MailboxError(
      "Could not refresh the Gmail token. It will be retried.",
      "transient",
      { cause },
    );
  }
}

/**
 * Marks the mailbox as unable to send.
 *
 * Not a soft warning: `evaluateSendChecks` refuses every message from a mailbox
 * that is not `healthy`, so this stops outreach until something sets it back.
 * Reserve it for faults that genuinely prevent *sending* — a Gmail token that
 * would not refresh, a Gmail 403. A fault in an adjacent feature belongs in
 * that feature's own column; see {@link markCalendarBlocked}.
 */
export async function markDegraded(
  data: ScopedDb,
  mailboxId: string,
  reason: string,
): Promise<void> {
  await data.mailboxes.update(
    mailboxId,
    { status: "degraded", lastError: reason },
    "mailbox.degraded",
  );
}

export async function markDisconnected(
  data: ScopedDb,
  mailboxId: string,
  reason: string,
): Promise<void> {
  await data.mailboxes.update(
    mailboxId,
    { status: "disconnected", lastError: reason },
    "mailbox.disconnected",
  );
}

/**
 * Records that Google Calendar is unusable for this mailbox — and, crucially,
 * does not touch `status`.
 *
 * This function exists because the obvious thing was tried and was wrong. A
 * calendar failure used to call {@link markDegraded}; the call site's own
 * comment explained that sending must survive a calendar problem, and then
 * `evaluateSendChecks` refused every message because the mailbox was no longer
 * `healthy`. An operator who had never opened Google Calendar had their entire
 * outreach silently stopped by a feature they were not using.
 *
 * The separation is the fix. `status` means "can this mailbox send"; nothing
 * about a calendar may write to it. See `calendarStatus` in the schema.
 */
export async function markCalendarBlocked(
  data: ScopedDb,
  mailboxId: string,
  reason: string,
): Promise<void> {
  await data.mailboxes.update(
    mailboxId,
    { calendarStatus: "blocked", calendarError: reason },
    "mailbox.calendar_blocked",
  );
}

/**
 * Records a calendar call that worked.
 *
 * Clearing on success is what keeps {@link markCalendarBlocked} from being a
 * one-way door: the operator opens calendar.google.com, the next push succeeds,
 * and the warning disappears without anyone having to remember to dismiss it.
 * Written unconditionally rather than only when previously blocked — one extra
 * update per calendar write is cheaper than a read to decide.
 */
export async function markCalendarHealthy(
  data: ScopedDb,
  mailboxId: string,
): Promise<void> {
  await data.mailboxes.update(
    mailboxId,
    { calendarStatus: "healthy", calendarError: null },
    "mailbox.calendar_healthy",
  );
}

export async function markHealthy(data: ScopedDb, mailboxId: string): Promise<void> {
  await data.mailboxes.update(
    mailboxId,
    { status: "healthy", lastError: null, lastSyncedAt: new Date() },
    "mailbox.healthy",
  );
}

/**
 * The mailbox a message is sent from.
 *
 * Phase 6 gives every campaign an explicit `mailboxId`; until campaigns exist,
 * and for any message sent outside one, the workspace's single healthy mailbox
 * is the answer. Deliberately refuses to guess when there is more than one:
 * picking arbitrarily would mean the operator cannot tell which identity a
 * prospect saw.
 */
export async function resolveSendingMailbox(
  data: ScopedDb,
  campaignMailboxId: string | null,
): Promise<Mailbox | null> {
  if (campaignMailboxId) {
    return (await data.mailboxes.findById(campaignMailboxId)) ?? null;
  }

  const connected = await data.mailboxes.findMany({ limit: 2 });
  return connected.length === 1 ? (connected[0] ?? null) : null;
}
