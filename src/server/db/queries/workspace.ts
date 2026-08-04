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

export interface WorkspaceSendingContext {
  name: string;
  /** §3.3's global kill switch. Re-read on every send, never cached. */
  sendingPaused: boolean;
  /** §3.2: required in the footer of every outbound email. */
  postalAddress: string | null;
  timezone: string;
  /**
   * §8 Phase 8's Cal.com link. Read on the send path because `{{bookingLink}}`
   * is rendered per message from it — see `src/server/meetings/booking-link.ts`.
   */
  bookingUrl: string | null;
}

/**
 * The workspace-level settings the send path needs.
 *
 * Read on every send rather than once per worker start, which is what §3.3's
 * "respected by the worker within one tick" requires of the kill switch: a
 * cached value would keep sending for as long as the process lived.
 *
 * @throws If the workspace has been deleted. Unlike the name lookup above,
 *   there is no safe neutral answer here — "not paused" would resume sending
 *   for a tenant that no longer exists.
 */
export async function getWorkspaceSendingContext(
  workspaceId: string,
): Promise<WorkspaceSendingContext> {
  const rows = await db
    .select({
      name: workspaces.name,
      sendingPaused: workspaces.sendingPaused,
      postalAddress: workspaces.postalAddress,
      timezone: workspaces.timezone,
      bookingUrl: workspaces.bookingUrl,
    })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);

  const row = rows[0];
  if (!row) throw new Error(`Workspace ${workspaceId} no longer exists.`);
  return row;
}

/** The kill switch — §3.3. Toggled from Settings, obeyed by the worker. */
export async function setSendingPaused(
  workspaceId: string,
  paused: boolean,
): Promise<void> {
  await db
    .update(workspaces)
    .set({ sendingPaused: paused, updatedAt: new Date() })
    .where(eq(workspaces.id, workspaceId));
}

/** §3.2's postal address, and the workspace clock the mailbox defaults to. */
export async function updateWorkspaceSettings(
  workspaceId: string,
  values: {
    postalAddress?: string | null;
    timezone?: string;
    name?: string;
    /** Phase 8's Cal.com link. Null clears it. */
    bookingUrl?: string | null;
  },
): Promise<void> {
  await db
    .update(workspaces)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(workspaces.id, workspaceId));
}
