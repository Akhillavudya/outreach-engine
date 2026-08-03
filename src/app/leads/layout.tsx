import { redirect } from "next/navigation";

import { AppNav } from "@/components/app-nav";
import { getSession } from "@/server/auth";
import { getWorkspaceName } from "@/server/db/queries/workspace";

/**
 * The console shell — `PLAN.md` §7.
 *
 * Wraps every lead surface, so the nav, the command palette and the theme
 * toggle are present on the grid, the import wizard and the manual-capture form
 * alike. A layout rather than a component each page renders, so navigating
 * between them does not tear down and rebuild the palette's key listener.
 *
 * The session check here does not replace the ones in the pages below it.
 * Layouts and pages render in parallel in the App Router, so a redirect here is
 * not a gate the page waits behind — it is a second, earlier chance to catch a
 * signed-out visitor, and every page still establishes its own session before
 * touching data.
 */
export default async function LeadsLayout({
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
