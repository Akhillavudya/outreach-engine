import { cookies } from "next/headers";
import { NextResponse } from "next/server";

import { clientEnv } from "@/env";
import { getSession } from "@/server/auth";
import { GoogleAuthError } from "@/server/clients/google";
import { getWorkspaceSendingContext } from "@/server/db/queries/workspace";
import { scopedDb } from "@/server/db/scoped";
import {
  ConnectError,
  connectMailbox,
  STATE_COOKIE,
  STATE_COOKIE_PATH,
  stateMatches,
} from "@/server/sending/connect";
import { MailboxError, googleOAuth } from "@/server/sending/mailbox";

/**
 * Where Google sends the operator back — `PLAN.md` §8 Phase 5.
 *
 * Everything that can go wrong here ends the same way: a redirect to
 * `/settings` carrying a short machine-readable code, which the settings page
 * turns into a sentence. The operator is in a browser mid-flow, and an HTTP
 * error code shown as a bare page would leave them on a dead end with their
 * mailbox in an unknown state.
 *
 * The code is single-use and short-lived, so the redirect never carries it, and
 * the state cookie is deleted on every path out of here — success, failure and
 * refusal alike — so a replayed callback finds nothing to match against.
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const jar = await cookies();
  const cookie = jar.get(STATE_COOKIE)?.value;

  // Deleted first, so every `return` below is already clean.
  jar.delete({ name: STATE_COOKIE, path: STATE_COOKIE_PATH });

  const session = await getSession();
  if (!session?.user?.workspaceId || !session.user.id) {
    return redirect("signed_out");
  }

  // The operator pressed "Cancel" on the consent screen. Not an error — say so
  // neutrally rather than reporting a failure they caused on purpose.
  const denied = url.searchParams.get("error");
  if (denied) {
    return redirect(denied === "access_denied" ? "cancelled" : "google_error");
  }

  if (!stateMatches(cookie, url.searchParams.get("state"))) {
    // Either CSRF, or a consent screen left open past the ten-minute window.
    // Indistinguishable from here, and both are fixed by starting again.
    return redirect("state_mismatch");
  }

  const code = url.searchParams.get("code");
  if (!code) return redirect("no_code");

  const oauth = (() => {
    try {
      return googleOAuth();
    } catch (cause) {
      if (cause instanceof MailboxError) return null;
      throw cause;
    }
  })();
  if (!oauth) return redirect("google_not_configured");

  try {
    const tokens = await oauth.exchangeCode(code);
    const identity = await oauth.identity(tokens.accessToken);

    const workspace = await getWorkspaceSendingContext(session.user.workspaceId);
    const data = scopedDb(session.user.workspaceId, { userId: session.user.id });

    const { mailbox, created } = await connectMailbox(data, {
      userId: session.user.id,
      identity,
      tokens,
      timezone: workspace.timezone,
    });

    const target = new URL("/settings", clientEnv.NEXT_PUBLIC_APP_URL);
    target.searchParams.set("mailbox", created ? "connected" : "reconnected");
    // The address, not the id: it is what the operator recognises, and it is
    // their own mailbox rather than anyone else's data.
    target.searchParams.set("mailbox_email", mailbox.email);
    return NextResponse.redirect(target);
  } catch (cause) {
    if (cause instanceof ConnectError) return redirect(cause.kind);
    if (cause instanceof GoogleAuthError) {
      return redirect(
        cause.kind === "misconfigured" ? "google_misconfigured" : "google_error",
      );
    }
    // Anything else is genuinely unexpected — let it reach the error reporter
    // rather than flattening it into a redirect that hides a bug.
    throw cause;
  }
}

function redirect(error: string): Response {
  const url = new URL("/settings", clientEnv.NEXT_PUBLIC_APP_URL);
  url.searchParams.set("mailbox_error", error);
  return NextResponse.redirect(url);
}
