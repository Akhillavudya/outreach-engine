import Link from "next/link";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { getSession, signOut } from "@/server/auth";

export const metadata = { title: "Status" };

/**
 * Phase 0 landing surface. Deliberately a build-status readout rather than a
 * marketing page — it gets replaced by the operator console shell in Phase 3,
 * and until then it should show only what actually exists.
 */

const phases = [
  { id: 0, name: "Foundation", state: "done" },
  { id: 1, name: "Data model, tenancy, auth", state: "done" },
  { id: 2, name: "Lead ingestion", state: "active" },
  { id: 3, name: "Lead database UI", state: "pending" },
  { id: 4, name: "AI personalisation", state: "pending" },
  { id: 5, name: "Sending engine", state: "pending" },
  { id: 6, name: "Campaigns and sequences", state: "pending" },
  { id: 7, name: "Inbox sync and reply classification", state: "pending" },
  { id: 8, name: "Meetings", state: "pending" },
  { id: 9, name: "Analytics", state: "pending" },
  { id: 10, name: "Hardening and launch", state: "pending" },
] as const;

type PhaseState = (typeof phases)[number]["state"];

const stateLabel: Record<PhaseState, string> = {
  done: "shipped",
  active: "in progress",
  pending: "not started",
};

// Colour is never the only signal (Section 7) — every state carries a glyph.
const stateGlyph: Record<PhaseState, string> = {
  done: "✓",
  active: "▸",
  pending: "·",
};

const stateClass: Record<PhaseState, string> = {
  done: "text-positive",
  active: "text-primary",
  pending: "text-muted-foreground",
};

export default async function StatusPage() {
  const session = await getSession();

  return (
    <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-8 px-6 py-16">
      <header className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-2xl font-semibold tracking-tight">OutreachEngine</h1>
          <Badge variant="outline">phase 2</Badge>
        </div>
        <p className="max-w-prose text-sm text-muted-foreground">
          Single-operator outreach system. The metric this product optimises is{" "}
          <strong className="font-medium text-foreground">
            positive replies per week
          </strong>
          . Everything else is diagnostic.
        </p>
      </header>

      <Separator />

      <section aria-labelledby="session" className="flex flex-col gap-3">
        <h2 id="session" className="text-sm font-medium tracking-tight">
          Session
        </h2>
        {session?.user ? (
          <div className="flex flex-wrap items-center justify-between gap-4">
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
              <dt className="text-muted-foreground">Signed in</dt>
              <dd className="font-mono">{session.user.email}</dd>
              <dt className="text-muted-foreground">Workspace</dt>
              <dd className="font-mono text-xs">{session.user.workspaceId}</dd>
              <dt className="text-muted-foreground">Role</dt>
              <dd className="font-mono">{session.user.role}</dd>
            </dl>
            <div className="flex items-center gap-2">
              <Button size="sm" nativeButton={false} render={<Link href="/leads" />}>
                Leads
              </Button>
              <form
                action={async () => {
                  "use server";
                  await signOut({ redirectTo: "/login" });
                }}
              >
                <Button type="submit" variant="outline" size="sm">
                  Sign out
                </Button>
              </form>
            </div>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            Not signed in.{" "}
            <Link
              href="/login"
              className="text-primary underline-offset-4 hover:underline"
            >
              Sign in with Google
            </Link>
            .
          </p>
        )}
      </section>

      <Separator />

      <section aria-labelledby="build-progress" className="flex flex-col gap-4">
        <h2 id="build-progress" className="text-sm font-medium tracking-tight">
          Build progress
        </h2>
        <ol className="flex flex-col">
          {phases.map((phase) => (
            <li
              key={phase.id}
              className="flex items-center gap-4 border-b border-border/60 py-2 last:border-b-0"
            >
              <span className="w-8 shrink-0 font-mono text-xs text-muted-foreground">
                {String(phase.id).padStart(2, "0")}
              </span>
              <span className="flex-1 text-sm">{phase.name}</span>
              <span className={`text-xs ${stateClass[phase.state]}`}>
                {stateGlyph[phase.state]} {stateLabel[phase.state]}
              </span>
            </li>
          ))}
        </ol>
      </section>

      <Separator />

      <section aria-labelledby="diagnostics" className="flex flex-col gap-3">
        <h2 id="diagnostics" className="text-sm font-medium tracking-tight">
          Diagnostics
        </h2>
        <Link
          href="/api/health"
          className="w-fit font-mono text-sm text-primary underline-offset-4 hover:underline"
        >
          GET /api/health
        </Link>
        <p className="text-xs text-muted-foreground">
          Reports database, queue, and mailbox status. Returns 503 only when the database
          is unreachable.
        </p>
      </section>
    </main>
  );
}
