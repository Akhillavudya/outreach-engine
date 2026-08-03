import "server-only";

import { eq } from "drizzle-orm";

import { db } from "../index";
import { workspaces } from "../schema";

/**
 * Reads about the tenant itself.
 *
 * `workspaces` is deliberately absent from the tenant registry — it *is* the
 * tenant, so it cannot be scoped by itself (see the comment on `tenantTables`).
 * That makes this one of the few reads that has to address the unscoped handle,
 * and it lives here because this directory is where the lint rule says such
 * code goes.
 *
 * It is not a hole in §0 rule 9: the id comes from the session, and the only
 * thing that can be learned is the name of the workspace the caller is already
 * signed in to.
 */
export async function getWorkspaceName(workspaceId: string): Promise<string> {
  const rows = await db
    .select({ name: workspaces.name })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);

  // A session pointing at a workspace that no longer exists is a broken
  // session, not a crash: the nav renders a neutral label and every page below
  // it will find nothing to show, which is the honest outcome.
  return rows[0]?.name ?? "Workspace";
}
