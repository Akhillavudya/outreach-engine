import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import { Separator } from "@/components/ui/separator";
import { getSession } from "@/server/auth";
import { getImportProgressAction } from "@/server/leads/import/actions";

import { ImportProgressView } from "./import-progress";

export const metadata = { title: "Import progress" };

/**
 * The progress and summary view for one import.
 *
 * Server-rendered with the current counters, then kept live by the client
 * component. Rendering the first frame on the server means an operator who
 * bookmarks this URL and comes back tomorrow sees the finished summary
 * immediately rather than an empty shell that fills in after a poll.
 */
export default async function ImportDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<React.JSX.Element> {
  const session = await getSession();
  if (!session?.user?.workspaceId) redirect("/login");

  const { id } = await params;
  const result = await getImportProgressAction(id);
  if (!result.ok) notFound();

  return (
    <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-6 px-6 py-12">
      <header className="flex flex-col gap-2">
        <nav aria-label="Breadcrumb">
          <Link
            href="/leads"
            className="font-mono text-xs text-muted-foreground underline-offset-4 hover:underline"
          >
            ← Leads
          </Link>
        </nav>
        <h1 className="text-2xl font-semibold tracking-tight">{result.data.filename}</h1>
      </header>

      <Separator />

      <ImportProgressView initial={result.data} />
    </main>
  );
}
