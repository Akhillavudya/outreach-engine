import { cookies } from "next/headers";
import { NextResponse } from "next/server";

import { clientEnv } from "@/env";
import { getSession } from "@/server/auth";
import { MailboxError, googleOAuth } from "@/server/sending/mailbox";
import {
  createOAuthState,
  STATE_COOKIE,
  STATE_COOKIE_PATH,
  STATE_TTL_SECONDS,
} from "@/server/sending/connect";

/**
 * Starts the Gmail mailbox grant — `PLAN.md` §2: "Ask for Gmail scopes
 * incrementally, when the user connects a mailbox — not at login."
 *
 * A route rather than a Server Action because the response *is* a redirect to
 * another origin, and because it has to set an httpOnly cookie in the same
 * response — neither of which an action returning a value to React can do.
 *
 * Authenticated, unlike its siblings under `/api/u` and `/api/t`: this one is
 * the operator asking for something on their own workspace's behalf.
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(): Promise<Response> {
  const session = await getSession();
  if (!session?.user?.workspaceId || !session.user.id) {
    // Signed out, probably from a stale tab. Send them to log in rather than
    // 401ing into an empty page.
    return NextResponse.redirect(new URL("/login", clientEnv.NEXT_PUBLIC_APP_URL));
  }

  const state = createOAuthState();
  let consentUrl: string;

  try {
    consentUrl = googleOAuth().consentUrl({
      state,
      // Pre-selects the account they signed in with. They can still choose
      // another — a sending mailbox need not be the login identity.
      loginHint: session.user.email ?? undefined,
    });
  } catch (cause) {
    if (cause instanceof MailboxError && cause.kind === "not_configured") {
      return NextResponse.redirect(settingsUrl("google_not_configured"));
    }
    throw cause;
  }

  const jar = await cookies();
  jar.set(STATE_COOKIE, state, {
    httpOnly: true,
    // `lax`, not `strict`: Google's callback is a top-level cross-site
    // navigation, and `strict` would withhold the cookie exactly when it is
    // needed. `lax` still sends it on a GET navigation, which is what arrives.
    sameSite: "lax",
    secure: clientEnv.NEXT_PUBLIC_APP_URL.startsWith("https:"),
    // Scoped to this flow, so the value is not attached to every request the
    // operator makes for the next ten minutes.
    path: STATE_COOKIE_PATH,
    maxAge: STATE_TTL_SECONDS,
  });

  return NextResponse.redirect(consentUrl);
}

function settingsUrl(error: string): URL {
  const url = new URL("/settings", clientEnv.NEXT_PUBLIC_APP_URL);
  url.searchParams.set("mailbox_error", error);
  return url;
}
