import { asc } from "drizzle-orm";
import Link from "next/link";
import { redirect } from "next/navigation";

import { getSession } from "@/server/auth";
import { scopedDb } from "@/server/db/scoped";

import { NewCampaignForm } from "./new-campaign-form";

export const metadata = { title: "New campaign" };

/**
 * Creating a campaign — name and mailbox, nothing else.
 *
 * The sequence is not asked for here on purpose. `createCampaignWithDefaultSequence`
 * seeds §8 Phase 6's stated defaults (0/3/7/14 days), and editing four real
 * steps is a better first experience than being asked to invent a cadence
 * before seeing one.
 */
export default async function NewCampaignPage(): Promise<React.JSX.Element> {
  const session = await getSession();
  if (!session?.user?.workspaceId) redirect("/login");

  const data = scopedDb(session.user.workspaceId, { userId: session.user.id ?? null });
  const mailboxes = await data.mailboxes.findMany({ orderBy: (t) => asc(t.createdAt) });

  return (
    <main className="mx-auto flex w-full max-w-[110rem] flex-1 flex-col gap-4 px-4 py-6 sm:px-6">
      <header className="flex flex-col gap-1">
        <h1 className="text-lg font-semibold tracking-tight">New campaign</h1>
        <p className="max-w-prose text-sm text-muted-foreground">
          It starts as a draft with four steps at 0, 3, 7 and 14 days. Nothing sends until
          you rewrite the steps and activate it.
        </p>
      </header>

      <NewCampaignForm
        mailboxes={mailboxes.map((mailbox) => ({
          id: mailbox.id,
          email: mailbox.email,
          status: mailbox.status,
        }))}
      />

      <Link
        href="/campaigns"
        className="font-mono text-xs text-muted-foreground underline-offset-4 hover:underline"
      >
        ← Back to campaigns
      </Link>
    </main>
  );
}
