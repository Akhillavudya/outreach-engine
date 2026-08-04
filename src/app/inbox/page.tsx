import Link from "next/link";
import { redirect } from "next/navigation";

import { getSession } from "@/server/auth";
import { listInboxReplies } from "@/server/db/queries/inbox";

import { InboxList } from "./inbox-list";

export const metadata = { title: "Inbox" };

/**
 * The unified inbox — `PLAN.md` §8 Phase 7: "Unified inbox view showing replies
 * grouped by intent, with the AI's classification visible and correctable —
 * corrections are logged as training signal."
 *
 * §1 names the metric the whole product optimises: positive replies per week.
 * This is the screen where that number is made of actual people, so it is
 * ordered by *what the operator should do next* rather than by time — the ones
 * who want to talk are at the top, and the noise is behind a tab.
 */
export default async function InboxPage(): Promise<React.JSX.Element> {
  const session = await getSession();
  if (!session?.user?.workspaceId) redirect("/login");

  const replies = await listInboxReplies(session.user.workspaceId);

  return (
    <main className="mx-auto flex w-full max-w-[110rem] flex-1 flex-col gap-4 px-4 py-6 sm:px-6">
      <header className="flex flex-col gap-1">
        <h1 className="text-lg font-semibold tracking-tight">Inbox</h1>
        <p className="max-w-prose text-sm text-muted-foreground">
          Every reply, grouped by what the sender meant. Sequences have already been
          stopped for anyone who wrote back — out-of-office replies were pushed back
          instead. If a label is wrong, change it: the correction is applied and recorded.
        </p>
      </header>

      {replies.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border px-6 py-16 text-center">
          <p className="text-sm text-muted-foreground">
            No replies yet. They appear here within two minutes of arriving.
          </p>
          <p className="mx-auto mt-2 max-w-prose text-xs text-muted-foreground">
            If you have sent mail and nothing is arriving, check that the mailbox is
            connected with permission to read replies — Gmail grants that separately from
            permission to send.
          </p>
          <Link
            href="/settings"
            className="mt-3 inline-block font-mono text-xs text-primary underline-offset-4 hover:underline"
          >
            Check the mailbox →
          </Link>
        </div>
      ) : (
        <InboxList replies={replies} />
      )}
    </main>
  );
}
