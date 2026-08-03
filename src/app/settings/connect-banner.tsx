"use client";

import { useSearchParams } from "next/navigation";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";

/**
 * The result of a round trip to Google's consent screen.
 *
 * The callback route cannot render — it has to redirect, or the operator ends
 * up on a bare `/api/...` URL with no way back — so it puts a short code in the
 * query string and this turns it into a sentence. §7: "every error message says
 * what to do next", which is why each entry below names an action.
 */

const SUCCESS: Record<string, string> = {
  connected: "Mailbox connected.",
  reconnected: "Mailbox reconnected. Sending can resume.",
};

const FAILURE: Record<string, { title: string; detail: string }> = {
  cancelled: {
    title: "Mailbox not connected",
    detail: "You cancelled on Google's consent screen. Nothing changed.",
  },
  signed_out: {
    title: "Your session expired",
    detail: "Sign in again, then start the connect flow from this page.",
  },
  state_mismatch: {
    title: "That connection attempt expired",
    detail:
      "The consent screen was open for more than ten minutes, or it was started in another browser. Press Connect again.",
  },
  no_code: {
    title: "Google did not return an authorisation code",
    detail: "Press Connect to try again.",
  },
  google_not_configured: {
    title: "Google OAuth is not set up",
    detail:
      "Set AUTH_GOOGLE_ID and AUTH_GOOGLE_SECRET in the environment and restart the app.",
  },
  google_misconfigured: {
    title: "Google rejected this application",
    detail:
      "Check that the redirect URI /api/mailboxes/google/callback is registered on the OAuth client, and that the client secret matches.",
  },
  google_error: {
    title: "Google could not complete the connection",
    detail: "This is usually temporary. Press Connect to try again.",
  },
  unverified_email: {
    title: "That Google address is unverified",
    detail:
      "Verify the address with Google, then connect it again. An unverified address is not proof you control the mailbox.",
  },
  missing_refresh_token: {
    title: "Google did not issue a refresh token",
    detail:
      "Remove this app at myaccount.google.com/permissions, then connect the mailbox again. Without one it would stop sending after an hour.",
  },
  wrong_account: {
    title: "That account cannot be connected here",
    detail: "Sign in to Google with the mailbox you want to send from, then try again.",
  },
};

export function ConnectBanner(): React.JSX.Element | null {
  const params = useSearchParams();

  const success = params.get("mailbox");
  if (success && SUCCESS[success]) {
    const email = params.get("mailbox_email");
    return (
      <Alert>
        <AlertTitle>{SUCCESS[success]}</AlertTitle>
        {email ? (
          <AlertDescription>
            Sending from {email}. Set its daily cap and window below before you start.
          </AlertDescription>
        ) : null}
      </Alert>
    );
  }

  const failure = params.get("mailbox_error");
  if (!failure) return null;

  // An unrecognised code still gets a banner. Silence would leave the operator
  // looking at an unchanged page wondering whether it worked.
  const message = FAILURE[failure] ?? {
    title: "The mailbox could not be connected",
    detail: "Press Connect to try again.",
  };

  return (
    <Alert variant="destructive">
      <AlertTitle>{message.title}</AlertTitle>
      <AlertDescription>{message.detail}</AlertDescription>
    </Alert>
  );
}
