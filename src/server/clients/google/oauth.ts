import { z } from "zod";

import { createHttpClient, HttpError, type HttpClient } from "../http";

/**
 * Google's OAuth 2.0 endpoints — `PLAN.md` §8 Phase 5: "Gmail OAuth mailbox
 * connect".
 *
 * §2 specifies **incremental authorisation**: "the same Google grant is reused
 * for Gmail and Calendar scopes … requested separately at mailbox-connect time
 * — not at login". Login asks for identity only (`src/server/auth/index.ts`);
 * this module asks for the send scope, and Phase 7's history sync and Phase 8's
 * calendar will each add theirs with `include_granted_scopes=true`, which makes
 * a later grant additive rather than a replacement.
 *
 * Phase 7 added `gmail.readonly` alongside `gmail.send`. Google cannot widen an
 * existing grant retroactively, so a mailbox connected under Phase 5 keeps a
 * send-only grant until the operator reconnects it once — which is why
 * `mailboxes.grantedScopes` records what was actually given, rather than the
 * app assuming it got what it asked for.
 */

const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const USERINFO_ENDPOINT = "https://openidconnect.googleapis.com/v1/userinfo";
const REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";

/**
 * What the mailbox connect flow asks for.
 *
 * `openid` + `email` are how the address of the connected mailbox is learned:
 * `gmail.send` alone does not authorise `users.getProfile`, so without them the
 * app would have to ask the operator to type the address it just connected.
 */
export const MAILBOX_SCOPES = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/gmail.send",
  /**
   * §5's `mailbox.sync`. `readonly` rather than `modify`: this system never
   * labels, archives or deletes anything in the operator's mailbox, and asking
   * for a permission it does not exercise is how a consent screen loses an
   * operator's trust — and Google's restricted-scope review.
   */
  "https://www.googleapis.com/auth/gmail.readonly",
  /**
   * §8 Phase 8's calendar sync. `calendar.events` rather than the full
   * `calendar` scope, for the same reason `readonly` was chosen above: this
   * system writes the events it books and never touches the operator's other
   * calendars.
   *
   * This is the second scope added after Phase 5, and it carries the same
   * consequence — a mailbox connected before this phase has no calendar access
   * until it is reconnected once. `grantedScopes` is what lets the settings
   * screen say so instead of `calendar.sync` finding out as a 403.
   */
  "https://www.googleapis.com/auth/calendar.events",
] as const;

export interface GoogleTokens {
  accessToken: string;
  /**
   * Present on the first consent and absent on refresh — Google returns a new
   * refresh token only when it issues one. A caller must keep the stored value
   * when this is null rather than overwrite it with nothing.
   */
  refreshToken: string | null;
  expiresAt: Date;
  scope: string;
}

export interface GoogleIdentity {
  email: string;
  emailVerified: boolean;
}

export type GoogleAuthErrorKind =
  | "revoked"
  | "misconfigured"
  | "rate_limited"
  | "transient"
  | "invalid_response";

export class GoogleAuthError extends Error {
  constructor(
    message: string,
    readonly kind: GoogleAuthErrorKind,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "GoogleAuthError";
  }

  /** Whether the mailbox needs the operator to reconnect it by hand. */
  get needsReconnect(): boolean {
    return this.kind === "revoked";
  }
}

const tokenSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().int().positive(),
  scope: z.string().default(""),
  token_type: z.string().optional(),
});

const userinfoSchema = z.object({
  email: z.string().min(1),
  email_verified: z.boolean().optional(),
});

/**
 * Google's error bodies are `{"error": "invalid_grant", ...}`. The code is what
 * separates "the operator revoked access in their Google account" from "the
 * client secret in the environment is wrong", and the two need opposite fixes.
 */
function googleErrorCode(body: string | undefined): string | null {
  if (!body) return null;
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === "object" && parsed !== null && "error" in parsed) {
      const value = (parsed as { error: unknown }).error;
      if (typeof value === "string") return value;
      // The userinfo endpoint nests it: {"error": {"status": "UNAUTHENTICATED"}}.
      if (typeof value === "object" && value !== null && "status" in value) {
        const status = (value as { status: unknown }).status;
        if (typeof status === "string") return status;
      }
    }
  } catch {
    // Not JSON. Fall through — the raw body still reaches the message.
  }
  return null;
}

function mapError(cause: unknown, action: string): GoogleAuthError {
  if (!(cause instanceof HttpError)) {
    return new GoogleAuthError(`${action} failed unexpectedly.`, "transient", { cause });
  }

  const code = googleErrorCode(cause.context.body);

  if (code === "invalid_grant") {
    return new GoogleAuthError(
      "Google rejected the stored grant — the mailbox was disconnected from the Google account, the password changed, or the token expired after long disuse. Reconnect the mailbox.",
      "revoked",
      { cause },
    );
  }

  if (code === "invalid_client" || code === "unauthorized_client") {
    return new GoogleAuthError(
      "Google rejected this application's credentials. Check AUTH_GOOGLE_ID and AUTH_GOOGLE_SECRET, and that the redirect URI is registered on the OAuth client.",
      "misconfigured",
      { cause },
    );
  }

  if (cause.kind === "rate_limited") {
    return new GoogleAuthError(
      "Google is rate-limiting token requests. It will be retried.",
      "rate_limited",
      { cause },
    );
  }

  if (cause.kind === "invalid_response") {
    return new GoogleAuthError(
      `Google returned an unexpected token response: ${cause.message}`,
      "invalid_response",
      { cause },
    );
  }

  // A 401 on userinfo means the access token is dead but the grant may be fine;
  // a plain 400 with no recognised code is a client-side mistake we cannot name.
  if (cause.context.status === 401) {
    return new GoogleAuthError(
      "Google rejected the access token. It will be refreshed and retried.",
      "revoked",
      { cause },
    );
  }

  return new GoogleAuthError(
    `${action} failed: ${code ?? cause.message}`,
    cause.retryable ? "transient" : "misconfigured",
    { cause },
  );
}

export interface GoogleOAuthConfig {
  clientId: string;
  clientSecret: string;
  /** Must exactly match one registered on the OAuth client. */
  redirectUri: string;
  /** Injected in tests. */
  http?: HttpClient;
}

export interface ConsentUrlOptions {
  /** Opaque CSRF value, returned unmodified on the callback. */
  state: string;
  /** Pre-fills the account chooser with the address being connected. */
  loginHint?: string | undefined;
}

export interface GoogleOAuthClient {
  consentUrl(options: ConsentUrlOptions): string;
  exchangeCode(code: string): Promise<GoogleTokens>;
  refresh(refreshToken: string): Promise<GoogleTokens>;
  identity(accessToken: string): Promise<GoogleIdentity>;
  /** Best-effort: tells Google to forget the grant when a mailbox is removed. */
  revoke(token: string): Promise<void>;
}

export function createGoogleOAuthClient(config: GoogleOAuthConfig): GoogleOAuthClient {
  const http =
    config.http ??
    createHttpClient({
      timeoutMs: 15_000,
      // The token endpoint is idempotent for refresh and for a code exchange
      // that has not yet been consumed, so retrying a transport failure is safe.
      retry: { attempts: 3, baseDelayMs: 500, maxDelayMs: 5_000 },
    });

  /** See `revoke` below for why this one does not retry. */
  const revokeHttp = (): HttpClient =>
    config.http ?? createHttpClient({ timeoutMs: 10_000, retry: { attempts: 1 } });

  const form = (fields: Record<string, string>): string =>
    new URLSearchParams(fields).toString();

  async function token(
    fields: Record<string, string>,
    action: string,
  ): Promise<GoogleTokens> {
    try {
      const payload = await http.request({
        path: TOKEN_ENDPOINT,
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form(fields),
        schema: tokenSchema,
      });

      return {
        accessToken: payload.access_token,
        refreshToken: payload.refresh_token ?? null,
        // Computed from the response rather than trusted from a clock the
        // caller supplies: `expires_in` is relative to when Google answered.
        expiresAt: new Date(Date.now() + payload.expires_in * 1_000),
        scope: payload.scope,
      };
    } catch (cause) {
      throw mapError(cause, action);
    }
  }

  return {
    consentUrl(options) {
      const url = new URL(AUTH_ENDPOINT);
      url.searchParams.set("client_id", config.clientId);
      url.searchParams.set("redirect_uri", config.redirectUri);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("scope", MAILBOX_SCOPES.join(" "));
      url.searchParams.set("state", options.state);
      // Without `offline` there is no refresh token, and the mailbox would stop
      // sending an hour after it was connected.
      url.searchParams.set("access_type", "offline");
      // Google withholds the refresh token on a *repeat* consent unless asked
      // again, which is exactly the case where a mailbox is being reconnected.
      url.searchParams.set("prompt", "consent");
      // §2's incremental authorisation: Phase 7 and Phase 8 add scopes to this
      // same grant instead of replacing it.
      url.searchParams.set("include_granted_scopes", "true");
      if (options.loginHint) url.searchParams.set("login_hint", options.loginHint);
      return url.toString();
    },

    exchangeCode(code) {
      return token(
        {
          code,
          client_id: config.clientId,
          client_secret: config.clientSecret,
          redirect_uri: config.redirectUri,
          grant_type: "authorization_code",
        },
        "Exchanging the Google authorisation code",
      );
    },

    refresh(refreshToken) {
      return token(
        {
          refresh_token: refreshToken,
          client_id: config.clientId,
          client_secret: config.clientSecret,
          grant_type: "refresh_token",
        },
        "Refreshing the Google access token",
      );
    },

    async identity(accessToken) {
      try {
        const payload = await http.request({
          path: USERINFO_ENDPOINT,
          headers: { authorization: `Bearer ${accessToken}` },
          schema: userinfoSchema,
        });
        return {
          email: payload.email.toLowerCase(),
          emailVerified: payload.email_verified ?? false,
        };
      } catch (cause) {
        throw mapError(cause, "Reading the Google account address");
      }
    },

    async revoke(value) {
      try {
        await revokeHttp().request({
          path: REVOKE_ENDPOINT,
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: form({ token: value }),
          schema: z.unknown(),
        });
      } catch {
        // Deliberately swallowed, and the failure is expected: Google answers
        // revocation with an empty body, which the JSON-parsing client cannot
        // read. Nothing here needs the response — the request having been *made*
        // is the whole effect. It runs on a one-attempt client so a genuinely
        // unreachable endpoint costs one round trip rather than three.
        //
        // Revocation is a courtesy to the operator's Google account. Failing it
        // must never block deleting the mailbox row, which is the part that
        // actually stops this system sending.
      }
    },
  };
}
