import { redirect } from "next/navigation";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { getSession, isGoogleConfigured, signIn } from "@/server/auth";

export const metadata = { title: "Sign in" };

/**
 * Sign-in.
 *
 * §2 names Google as the only provider, so there is no form and nothing to
 * choose — the page exists to give the operator one button and, when the
 * OAuth client is not configured, to say exactly that rather than fail with a
 * blank redirect.
 */

interface LoginPageProps {
  searchParams: Promise<{ error?: string; callbackUrl?: string }>;
}

/** Auth.js error codes the operator can actually act on. §7: errors say what to do. */
const errorMessages: Record<string, string> = {
  OAuthAccountNotLinked:
    "That email is already registered through a different sign-in method.",
  AccessDenied:
    "Google declined the sign-in. Check that this account is a permitted test user on the OAuth consent screen.",
  Configuration:
    "The Google OAuth client is misconfigured. Check AUTH_GOOGLE_ID and AUTH_GOOGLE_SECRET, and that the redirect URI matches exactly.",
};

export default async function LoginPage({ searchParams }: LoginPageProps) {
  const session = await getSession();
  if (session?.user) redirect("/");

  const { error, callbackUrl } = await searchParams;
  const configured = isGoogleConfigured();

  return (
    <main className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center gap-6 px-6 py-16">
      <header className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold tracking-tight">OutreachEngine</h1>
        <p className="text-sm text-muted-foreground">Sign in to reach your workspace.</p>
      </header>

      {error ? (
        <Alert variant="destructive">
          <AlertTitle>Sign-in failed</AlertTitle>
          <AlertDescription>
            {errorMessages[error] ?? `Google returned an error (${error}). Try again.`}
          </AlertDescription>
        </Alert>
      ) : null}

      {configured ? (
        <form
          action={async () => {
            "use server";
            await signIn("google", { redirectTo: callbackUrl ?? "/" });
          }}
        >
          <Button type="submit" className="w-full">
            Continue with Google
          </Button>
        </form>
      ) : (
        <Alert>
          <AlertTitle>Google sign-in is not configured</AlertTitle>
          <AlertDescription>
            Set <code className="font-mono">AUTH_GOOGLE_ID</code> and{" "}
            <code className="font-mono">AUTH_GOOGLE_SECRET</code> in{" "}
            <code className="font-mono">.env.local</code>, then restart the server. The
            OAuth client&apos;s redirect URI must be{" "}
            <code className="font-mono">
              http://localhost:3000/api/auth/callback/google
            </code>
            .
          </AlertDescription>
        </Alert>
      )}
    </main>
  );
}
