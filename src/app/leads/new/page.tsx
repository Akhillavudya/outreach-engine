import Link from "next/link";
import { redirect } from "next/navigation";

import { Separator } from "@/components/ui/separator";
import { getSession } from "@/server/auth";

import { NewLeadForm } from "./new-lead-form";

export const metadata = { title: "Add a lead" };

export default async function NewLeadPage(): Promise<React.JSX.Element> {
  const session = await getSession();
  if (!session?.user?.workspaceId) redirect("/login");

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
        <h1 className="text-2xl font-semibold tracking-tight">Add a lead by hand</h1>
        <p className="max-w-prose text-sm text-muted-foreground">
          For the prospect you just found yourself. Everything here goes through the same
          checks as an import — suppression, duplicates, and email verification.
        </p>
      </header>

      <Separator />

      <NewLeadForm />
    </main>
  );
}
