import { redirect } from "next/navigation";

import { getSession } from "@/server/auth";
import { listVersions, OUTREACH_PROMPT, promptVariables } from "@/server/ai/prompts";
import { scopedDb } from "@/server/db/scoped";
import { playgroundLeads } from "@/server/db/queries/generations";

import { Playground } from "./playground";

export const metadata = { title: "Prompt playground" };

/**
 * §6: "Build a prompt playground page: pick a real lead, run the active prompt
 * and a draft version side by side, compare, promote the draft to active. This
 * is how the operator improves reply rate over time and it is worth building
 * properly."
 */
export default async function PlaygroundPage(): Promise<React.JSX.Element> {
  const session = await getSession();
  if (!session?.user?.workspaceId) redirect("/login");

  const data = scopedDb(session.user.workspaceId, { userId: session.user.id ?? null });
  const [versions, leads] = await Promise.all([
    listVersions(data, OUTREACH_PROMPT),
    playgroundLeads(session.user.workspaceId),
  ]);

  return (
    <main className="mx-auto flex w-full max-w-[110rem] flex-1 flex-col gap-4 px-4 py-6 sm:px-6">
      <header className="flex flex-col gap-1">
        <h1 className="text-lg font-semibold tracking-tight">Prompt playground</h1>
        <p className="max-w-prose text-sm text-muted-foreground">
          Run two versions against the same real lead and compare them. Leads are ordered
          by how much the brief has to work with, so the top of the list exercises the
          prompt hardest.
        </p>
      </header>

      {versions.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border px-6 py-16 text-center text-sm text-muted-foreground">
          No prompt versions yet. Run <code className="font-mono">npm run db:seed</code>{" "}
          to create v1.
        </p>
      ) : leads.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border px-6 py-16 text-center text-sm text-muted-foreground">
          No leads with a job title yet. Import some first — the playground runs against
          real prospects, never invented ones.
        </p>
      ) : (
        <Playground
          leads={leads}
          versions={versions.map((version) => ({
            id: version.id,
            version: version.version,
            active: version.active,
            systemPrompt: version.systemPrompt,
            userTemplate: version.userTemplate,
            variables: promptVariables(version),
          }))}
        />
      )}
    </main>
  );
}
