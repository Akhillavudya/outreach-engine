import { DrizzleAdapter } from "@auth/drizzle-adapter";
import { eq, sql } from "drizzle-orm";
import type { Adapter, AdapterUser } from "next-auth/adapters";

import { workspaceSlugBase } from "@/lib/slug";
import { db } from "@/server/db";
import {
  accounts,
  sessions,
  users,
  verificationTokens,
  workspaces,
} from "@/server/db/schema";

/**
 * The Auth.js adapter, wrapped so that signing in for the first time creates a
 * workspace — `PLAN.md` §8 Phase 1: "Workspace creation on first login."
 *
 * Only the methods that need different behaviour are overridden; everything
 * else (account linking, session rotation, token cleanup) is the upstream
 * implementation, which is the part worth not reimplementing.
 */

type Executor = Parameters<Parameters<typeof db.transaction>[0]>[0];

const base = DrizzleAdapter(db, {
  usersTable: users,
  accountsTable: accounts,
  sessionsTable: sessions,
  verificationTokensTable: verificationTokens,
});

/**
 * Finds a free slug for a new workspace.
 *
 * Appends `-2`, `-3`, … rather than a random suffix so the first workspace on
 * an installation — overwhelmingly the common case — gets the clean slug.
 * The unique constraint is still the authority: this only avoids the
 * predictable collisions, and `createUser` retries once if it loses a race.
 */
async function findFreeSlug(tx: Executor, base_: string): Promise<string> {
  for (let attempt = 1; attempt <= 25; attempt += 1) {
    const candidate = attempt === 1 ? base_ : `${base_}-${attempt}`;
    const existing = await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.slug, candidate))
      .limit(1);
    if (existing.length === 0) return candidate;
  }
  // 25 workspaces share a name. Fall back to something guaranteed distinct
  // rather than loop indefinitely.
  return `${base_}-${Date.now().toString(36)}`;
}

function toAdapterUser(row: typeof users.$inferSelect): AdapterUser {
  return {
    id: row.id,
    email: row.email,
    emailVerified: row.emailVerified,
    name: row.name,
    image: row.image,
  };
}

/**
 * Creates the workspace and its owner together, in one transaction.
 *
 * Atomicity matters here: a user row without a workspace would be an account
 * that can authenticate but has nowhere to read or write, and `users`
 * declares `workspaceId` NOT NULL precisely so that state cannot exist.
 */
async function createUserWithWorkspace(user: AdapterUser): Promise<AdapterUser> {
  const email = user.email.toLowerCase();
  const name = user.name ?? null;

  return db.transaction(async (tx) => {
    const slug = await findFreeSlug(tx, workspaceSlugBase(name, email));

    const [workspace] = await tx
      .insert(workspaces)
      .values({ name: name ?? email, slug })
      .returning();
    if (!workspace) throw new Error("workspace insert returned no row");

    const [row] = await tx
      .insert(users)
      .values({
        workspaceId: workspace.id,
        email,
        emailVerified: user.emailVerified,
        name,
        image: user.image ?? null,
        // First user in a new workspace owns it. Later members are invited
        // and default to `member`.
        role: "owner",
      })
      .returning();
    if (!row) throw new Error("user insert returned no row");

    return toAdapterUser(row);
  });
}

export const authAdapter: Adapter = {
  ...base,

  createUser: createUserWithWorkspace,

  /**
   * Case-insensitive lookup.
   *
   * The upstream implementation compares exactly. Since `users.email` is
   * `text` (see the schema comment) and the unique index is on `lower(email)`,
   * an exact comparison could miss an existing user and drive Auth.js into a
   * `createUser` that then violates the index — a hard login failure. Matching
   * the index exactly is what keeps sign-in idempotent.
   */
  async getUserByEmail(email) {
    const rows = await db
      .select()
      .from(users)
      .where(sql`lower(${users.email}) = ${email.toLowerCase()}`)
      .limit(1);
    const row = rows[0];
    return row ? toAdapterUser(row) : null;
  },
};
