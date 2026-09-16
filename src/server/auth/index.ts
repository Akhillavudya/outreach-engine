import NextAuth, { type NextAuthConfig } from "next-auth";
import Google from "next-auth/providers/google";
import { eq } from "drizzle-orm";
import { z } from "zod";

import { serverEnv } from "@/env";
import { db } from "@/server/db";
import { users } from "@/server/db/schema";
import { authAdapter } from "./adapter";

/**
 * Auth.js v5 — `PLAN.md` §2: "Auth.js v5 (NextAuth) with Google OAuth as the
 * only provider."
 *
 * Login requests identity scopes only. §2 is explicit that the Gmail and
 * Calendar grants are *incremental*, "requested separately at mailbox-connect
 * time — not at login": asking for mailbox access on the sign-in screen is the
 * fastest way to make a first-run consent dialog look alarming, and it is not
 * needed until Phase 5.
 */

/**
 * Whether Google credentials are present.
 *
 * They are optional in `src/env.ts` so the app still boots, builds, and tests
 * without them — CI has no OAuth client. The login page reads this to show a
 * configuration message instead of a dead button.
 */
export function isGoogleConfigured(): boolean {
  const env = serverEnv();
  return Boolean(env.AUTH_GOOGLE_ID && env.AUTH_GOOGLE_SECRET);
}

function providers(): NextAuthConfig["providers"] {
  const env = serverEnv();
  if (!env.AUTH_GOOGLE_ID || !env.AUTH_GOOGLE_SECRET) return [];

  return [
    Google({
      clientId: env.AUTH_GOOGLE_ID,
      clientSecret: env.AUTH_GOOGLE_SECRET,
      /**
       * Google is the only provider configured here, and it verifies ownership
       * of every address it returns — so an email arriving from Google is
       * proof, not a claim. The "dangerous" in the name warns about providers
       * that let a caller assert an arbitrary unverified address, which would
       * let an attacker take over an account by registering that address
       * elsewhere. With a single verified issuer there is no second path in.
       *
       * Without this, any user row that exists *before* its first sign-in is
       * unreachable: the adapter matches it by email, Auth.js finds no linked
       * account, and login fails with `OAuthAccountNotLinked`. That is exactly
       * the row `npm run db:seed` writes from `SEED_OWNER_EMAIL`, whose stated
       * purpose (`scripts/seed-dev.ts`) is to let the operator adopt the
       * seeded workspace on first login rather than create a second one — and
       * it is what an invited member would hit too.
       */
      allowDangerousEmailAccountLinking: true,
      authorization: {
        params: {
          scope: "openid email profile",
          // Google only returns a refresh token on the first consent unless
          // asked again. Phase 5 needs one for the mailbox grant.
          access_type: "offline",
          prompt: "consent",
        },
      },
    }),
  ];
}

/**
 * The workspace context carried on every session.
 *
 * Parsed from the database rather than trusted from the adapter's row shape —
 * §0 rule 8 wants external input validated, and "whatever the adapter handed
 * back" counts. If this ever fails to parse, the session is genuinely broken
 * and failing loudly is correct.
 */
const sessionContextSchema = z.object({
  workspaceId: z.uuid(),
  role: z.enum(["owner", "member"]),
});

export type SessionContext = z.infer<typeof sessionContextSchema>;

export const authConfig: NextAuthConfig = {
  adapter: authAdapter,
  providers: providers(),
  // Database sessions, not JWT: the operator can be signed out immediately by
  // deleting a row, and a role or workspace change takes effect on the next
  // request rather than whenever a token happens to expire.
  session: { strategy: "database" },
  pages: { signIn: "/login" },
  callbacks: {
    async session({ session, user }) {
      const rows = await db
        .select({ workspaceId: users.workspaceId, role: users.role })
        .from(users)
        .where(eq(users.id, user.id))
        .limit(1);

      const context = sessionContextSchema.parse(rows[0]);
      session.user.id = user.id;
      session.user.workspaceId = context.workspaceId;
      session.user.role = context.role;
      return session;
    },
  },
  trustHost: true,
};

export const { handlers, auth, signIn, signOut } = NextAuth(authConfig);

/**
 * The session, or `null`. Use in server components and route handlers.
 *
 * Prefer {@link requireSession} anywhere the code cannot sensibly continue
 * without a workspace.
 */
export async function getSession() {
  return auth();
}

export interface AuthenticatedSession {
  userId: string;
  workspaceId: string;
  role: SessionContext["role"];
  email: string;
}

/**
 * Returns the signed-in user's identity and workspace, or throws.
 *
 * This is the function that turns "there is a session" into "there is a
 * workspace id to scope every query by" — the handoff between auth and
 * `scopedDb`.
 *
 * @throws If there is no session. Callers in the UI should check
 *   {@link getSession} and redirect instead of catching this.
 */
export async function requireSession(): Promise<AuthenticatedSession> {
  const session = await auth();
  const user = session?.user;
  if (!user?.id || !user.workspaceId || !user.email) {
    throw new Error("not authenticated");
  }
  return {
    userId: user.id,
    workspaceId: user.workspaceId,
    role: user.role ?? "member",
    email: user.email,
  };
}
