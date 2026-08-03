import { redirect } from "next/navigation";

import { AppNav } from "@/components/app-nav";
import { getSession } from "@/server/auth";
import { getWorkspaceName } from "@/server/db/queries/workspace";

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
export async function ConsoleShell({
  children,
}: {
  children: React.ReactNode;
}): Promise<React.JSX.Element> {
  const session = await getSession();
  if (!session?.user?.workspaceId) redirect("/login");

  const workspaceName = await getWorkspaceName(session.user.workspaceId);

  return (
    <div className="flex min-h-full flex-1 flex-col">
      <AppNav workspaceName={workspaceName} />
      {children}
    </div>
  );
}
