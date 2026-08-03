import Link from "next/link";
import { redirect } from "next/navigation";

import { getSession } from "@/server/auth";
import { listPendingApprovals } from "@/server/db/queries/campaigns";
import { listDrafts } from "@/server/db/queries/generations";

import { DraftQueue } from "./draft-queue";

export const metadata = { title: "Drafts" };

/**
 * The review queue — `PLAN.md` §8 Phase 4's "generation review UI with
 * side-by-side edit and diff tracking", plus Phase 6's held sequence steps.
 *
 * §10's target sets the shape: "review 200 AI-drafted messages in under 40
 * minutes" is twelve seconds per draft, which is only possible if the list
 * itself answers *why this email is personal* without the operator opening
 * anything. That is what `personalisationHook` is for, and why it is the widest
 * column.
 */
export default async function DraftsPage(): Promise<React.JSX.Element> {
  const session = await getSession();
  if (!session?.user?.workspaceId) redirect("/login");

  const [generations, sequences] = await Promise.all([
    listDrafts(session.user.workspaceId),
    listPendingApprovals(session.user.workspaceId),
  ]);

  return (
    <main className="mx-auto flex w-full max-w-[110rem] flex-1 flex-col gap-4 px-4 py-6 sm:px-6">
      <header className="flex flex-col gap-1">
        <h1 className="text-lg font-semibold tracking-tight">Drafts</h1>
        <p className="max-w-prose text-sm text-muted-foreground">
          Everything written but not yet sent — one-off AI drafts, and sequence steps a
          campaign is holding for you. Read it, edit it if you need to, approve it.
          Low-confidence drafts cannot be sent automatically; they need something specific
          about the business first.
        </p>
      </header>

      {generations.length === 0 && sequences.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border px-6 py-16 text-center">
          <p className="text-sm text-muted-foreground">
            No drafts yet. Open a lead and generate one, or select several in the grid and
            generate in bulk.
          </p>
          <p className="mx-auto mt-2 max-w-prose text-xs text-muted-foreground">
            LinkedIn and WhatsApp steps never appear here — the system cannot send those,
            so they wait on{" "}
            <Link
              href="/tasks"
              className="text-primary underline-offset-4 hover:underline"
            >
              Tasks
            </Link>{" "}
            with a copy button and a link to the conversation.
          </p>
          <Link
            href="/leads"
            className="mt-3 inline-block font-mono text-xs text-primary underline-offset-4 hover:underline"
          >
            Go to leads →
          </Link>
        </div>
      ) : (
        <DraftQueue generations={generations} sequences={sequences} />
      )}
    </main>
  );
}
