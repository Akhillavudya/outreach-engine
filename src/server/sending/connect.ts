import { randomBytes, timingSafeEqual } from "node:crypto";

import { eq } from "drizzle-orm";

import {
  CALENDAR_SCOPE,
  type GoogleIdentity,
  type GoogleTokens,
} from "@/server/clients/google";
import type { ScopedDb } from "@/server/db/scoped";

import { markDisconnected, storeTokens, type Mailbox } from "./mailbox";

/**
 * Connecting a Gmail mailbox — `PLAN.md` §8 Phase 5: "Gmail OAuth mailbox
 * connect with encrypted token storage".
 *
 * The route handlers are thin shells over this: they own cookies and redirects,
 * this owns the CSRF value and what a completed grant does to the database.
 * Split that way so the interesting half is testable without a request.
 */

/** Ten minutes is longer than any consent screen and shorter than a stale tab. */
export const STATE_TTL_SECONDS = 600;

export const STATE_COOKIE = "outreach_mailbox_oauth";

/**
 * Both routes in this flow live under here, so the cookie reaches the callback
 * and nothing else. A `/` cookie would ride along on every request the operator
 * makes for the next ten minutes for no reason.
 */
export const STATE_COOKIE_PATH = "/api/mailboxes/google";

/**
 * The OAuth `state` value.
 *
 * 128 bits of randomness, held in an httpOnly cookie and echoed back by Google.
 * The workspace is deliberately *not* encoded in it: it comes from the session
 * on the callback, so a state value stolen from one operator cannot be used to
 * attach a mailbox to another's workspace even if the cookie leaked. The state
 * proves only "this callback answers a consent screen this browser opened",
 * which is exactly what CSRF protection is for and nothing more.
 */
export function createOAuthState(): string {
  return randomBytes(16).toString("base64url");
}

/** Constant-time, and false for anything missing or the wrong length. */
export function stateMatches(
  cookie: string | undefined,
  returned: string | null,
): boolean {
  if (!cookie || !returned) return false;

  const a = Buffer.from(cookie, "utf8");
  const b = Buffer.from(returned, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export class ConnectError extends Error {
  constructor(
    message: string,
    readonly kind: "unverified_email" | "wrong_account" | "missing_refresh_token",
  ) {
    super(message);
    this.name = "ConnectError";
  }
}

export interface ConnectResult {
  mailbox: Mailbox;
  /** False when this reconnected a mailbox that already existed. */
  created: boolean;
}

/**
 * Records a completed grant against a mailbox row, creating it if needed.
 *
 * Keyed on the address Google reports, not on anything the browser sent: the
 * unique index on `(workspaceId, email)` then makes reconnecting the same
 * mailbox an update rather than a duplicate, which is what makes the connect
 * button safe to press twice (§0 rule 7).
 *
 * @throws {ConnectError} `unverified_email` — an unverified Google address is
 *   not proof of control of the mailbox, and sending from it would be sending
 *   from an identity we cannot show the operator owns.
 * @throws {ConnectError} `missing_refresh_token` — without one the mailbox
 *   works for an hour and then stops. Better to refuse now, with an
 *   instruction, than to look connected and die overnight.
 */
export async function connectMailbox(
  data: ScopedDb,
  input: {
    userId: string;
    identity: GoogleIdentity;
    tokens: GoogleTokens;
    /** The workspace clock, used as the mailbox's default sending timezone. */
    timezone: string;
  },
): Promise<ConnectResult> {
  if (!input.identity.emailVerified) {
    throw new ConnectError(
      "Google reports this address as unverified. Verify it with Google, then connect it again.",
      "unverified_email",
    );
  }

  const email = input.identity.email.toLowerCase();
  const existing = await data.mailboxes.findFirst({ where: (t) => eq(t.email, email) });

  // Google only issues a refresh token on the first consent for a client, which
  // is why the consent URL sets `prompt=consent` — but a grant that arrives
  // without one and has none stored is unusable, and must say so.
  if (!input.tokens.refreshToken && !existing?.encryptedRefreshToken) {
    throw new ConnectError(
      "Google did not return a refresh token. Remove this app at myaccount.google.com/permissions and connect the mailbox again.",
      "missing_refresh_token",
    );
  }

  const mailboxId =
    existing?.id ??
    (
      await data.mailboxes.insert(
        {
          userId: input.userId,
          provider: "gmail",
          email,
          // Everything else keeps its schema default: a 50/day cap, a 09:00–17:00
          // weekday window, and `status: disconnected` until the tokens land two
          // lines below. Warm-up is left null on purpose — see `./warmup.ts`;
          // starting the ramp is the operator's declaration, not a side effect
          // of connecting.
          timezone: input.timezone,
        },
        "mailbox.connected",
      )
    ).id;

  const mailbox = await storeTokens(data, mailboxId, input.tokens);
  if (!mailbox) {
    throw new Error(`Mailbox ${mailboxId} vanished while connecting.`);
  }

  // A grant that now carries the calendar scope has answered whatever the
  // blocked-calendar notice was asking for, so the notice goes.
  //
  // Cleared here rather than in `storeTokens`, which also runs on every hourly
  // token refresh — clearing there would make a genuine block disappear and
  // reappear once an hour. A reconnect is the operator doing something; a
  // refresh is not.
  if (
    mailbox.calendarStatus === "blocked" &&
    (mailbox.grantedScopes ?? "").split(/\s+/).includes(CALENDAR_SCOPE)
  ) {
    const reconnected = await data.mailboxes.update(
      mailbox.id,
      { calendarStatus: "unknown", calendarError: null },
      "mailbox.calendar_reconnected",
    );
    return { mailbox: reconnected ?? mailbox, created: !existing };
  }

  return { mailbox, created: !existing };
}

/**
 * Disconnects a mailbox: forgets the credentials here, and asks Google to
 * forget the grant.
 *
 * The row is kept rather than deleted. `messages.providerMessageId` and every
 * activity that names this mailbox would otherwise point at nothing, and the
 * operator would lose the record of what was sent from an address they used for
 * six months. Emptying the token columns is what makes it non-sending.
 */
export async function disconnectMailbox(
  data: ScopedDb,
  mailboxId: string,
  revoke: (refreshToken: string) => Promise<void>,
  decrypt: (mailbox: Mailbox) => string | null,
): Promise<void> {
  const mailbox = await data.mailboxes.findById(mailboxId);
  if (!mailbox) return;

  const refreshToken = decrypt(mailbox);
  if (refreshToken) {
    // Best-effort by design: the local credentials are gone either way, and a
    // Google outage must not leave the operator unable to disconnect.
    await revoke(refreshToken).catch(() => {});
  }

  await data.mailboxes.update(
    mailboxId,
    { encryptedAccessToken: null, encryptedRefreshToken: null, tokenExpiresAt: null },
    "mailbox.disconnected",
  );
  await markDisconnected(data, mailboxId, "Disconnected by the operator.");
}
