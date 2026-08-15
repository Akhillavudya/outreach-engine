import { cookies } from "next/headers";
import { redirect } from "next/navigation";

import { AppNav, type SendingSummary } from "@/components/app-nav";
import { getSession } from "@/server/auth";
import { sendCountForDate } from "@/server/db/queries/sending";
import { getWorkspaceSendingContext } from "@/server/db/queries/workspace";
import { scopedDb } from "@/server/db/scoped";
import { warmupState } from "@/server/sending/warmup";
import { isWithinWindow } from "@/server/sending/window";
import { localDate } from "@/server/sending/zone";

/**
 * The console chrome, shared by every authenticated surface — `PLAN.md` §7.
 *
 * Extracted from `app/leads/layout.tsx` when Phase 4 added `/drafts` and
 * `/ai/*`: three layouts repeating the same session check and nav render is
 * three places for them to drift apart.
 *
 * The session check here does not replace the ones in the pages below it.
 * Layouts and pages render in parallel in the App Router, so a redirect here is
 * not a gate the page waits behind — it is a second, earlier chance to catch a
 * signed-out visitor, and every page still establishes its own session before
 * touching data.
 */

/** Read here, written by `app-nav.tsx`. See the note on the constant there. */
const COLLAPSED_COOKIE = "oe-nav-collapsed";

export async function ConsoleShell({
  children,
}: {
  children: React.ReactNode;
}): Promise<React.JSX.Element> {
  const session = await getSession();
  if (!session?.user?.workspaceId) redirect("/login");

  const workspaceId = session.user.workspaceId;
  const now = new Date();

  // Throws when the session points at a workspace that has been deleted. That
  // is a broken session rather than a crash, and the honest response is to send
  // the visitor back to sign in — there is no chrome to draw for a tenant that
  // does not exist.
  const workspace = await getWorkspaceSendingContext(workspaceId).catch(() => null);
  if (!workspace) redirect("/login");

  const jar = await cookies();

  const data = scopedDb(workspaceId, { userId: session.user.id ?? null });
  const mailboxes = await data.mailboxes.findMany({ orderBy: (t) => t.createdAt });

  /*
   * Everything below is recomputed per request, using the same functions the
   * send path calls — §7's "every automated decision must be visible". A cached
   * warm-up limit would be wrong for most of the day it was cached on, and a
   * chrome that reports yesterday's ceiling is worse than one that reports none.
   *
   * In practice this is one or two mailboxes, so the per-mailbox count is a
   * couple of indexed reads rather than a fan-out.
   */
  const counts = await Promise.all(
    mailboxes.map((mailbox) =>
      sendCountForDate({
        workspaceId,
        mailboxId: mailbox.id,
        date: localDate(now, mailbox.timezone),
      }),
    ),
  );

  const sending: SendingSummary = {
    sentToday: counts.reduce((total, n) => total + n, 0),
    limitToday: mailboxes.reduce(
      (total, mailbox) =>
        total +
        warmupState(
          {
            warmupStartedAt: mailbox.warmupStartedAt,
            dailyCap: mailbox.dailyCap,
            timezone: mailbox.timezone,
          },
          now,
        ).limit,
      0,
    ),
    mailboxCount: mailboxes.length,
    // "Open" if *any* mailbox may send now: the operator wants to know whether
    // the worker is idle by design, and one open window is enough for it not
    // to be.
    windowOpen: mailboxes.some((mailbox) =>
      isWithinWindow(
        {
          timezone: mailbox.timezone,
          sendingDays: mailbox.sendingDays,
          windowStart: mailbox.windowStart,
          windowEnd: mailbox.windowEnd,
        },
        now,
      ),
    ),
    // Ordered by what stops sending hardest. The kill switch outranks a broken
    // mailbox because it is deliberate, and "no mailbox" outranks health because
    // an empty console is a setup problem, not a fault.
    status: workspace.sendingPaused
      ? "paused"
      : mailboxes.length === 0
        ? "no-mailbox"
        : mailboxes.some((mailbox) => mailbox.status !== "healthy")
          ? "attention"
          : "ready",
  };

  return (
    <AppNav
      workspaceName={workspace.name}
      defaultCollapsed={jar.get(COLLAPSED_COOKIE)?.value === "1"}
      sending={sending}
    >
      {children}
    </AppNav>
  );
}
