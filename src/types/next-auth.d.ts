import type { DefaultSession } from "next-auth";

/**
 * Adds the tenancy fields to Auth.js's session type.
 *
 * Without this, `session.user.workspaceId` would not exist in the type system
 * and every caller would need a cast to reach the one field that makes the
 * session useful. The values are populated by the `session` callback in
 * `src/server/auth/index.ts`.
 */
declare module "next-auth" {
  interface Session {
    user: {
      id: string;
      workspaceId: string;
      role: "owner" | "member";
    } & DefaultSession["user"];
  }
}

export {};
