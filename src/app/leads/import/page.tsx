import Link from "next/link";
import { redirect } from "next/navigation";

import { Separator } from "@/components/ui/separator";
import { getSession } from "@/server/auth";

import { ImportWizard } from "./import-wizard";

export const metadata = { title: "Import leads" };

/**
 * `PLAN.md` §8 Phase 2's CSV importer.
 *
 * A server component that does nothing but establish the session and hand off
 * — the wizard is stateful across three steps and has to be a client
 * component, but the auth boundary stays on the server where it belongs.
 */
export default async function ImportLeadsPage(): Promise<React.JSX.Element> {
  const session = await getSession();
  if (!session?.user?.workspaceId) redirect("/login");

  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 px-6 py-12">
      <header className="flex flex-col gap-2">
        <nav aria-label="Breadcrumb">
          <Link
            href="/leads"
            className="font-mono text-xs text-muted-foreground underline-offset-4 hover:underline"
          >
            ← Leads
          </Link>
        </nav>
        <h1 className="text-2xl font-semibold tracking-tight">Import from CSV</h1>
        <p className="max-w-prose text-sm text-muted-foreground">
          Nothing is written until you confirm. Duplicates, suppressed addresses and
          unusable rows are counted first, and every rejected row comes back in a report
          you can download.
        </p>
      </header>

      <Separator />

      <ImportWizard />
    </main>
  );
}
