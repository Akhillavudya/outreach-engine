import { NextResponse } from "next/server";

import { sql } from "@/server/db";
import { buildHealthReport } from "@/server/health";

// Never cached, never prerendered — a stale health check is worse than none.
export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET() {
  const report = await buildHealthReport({
    pingDatabase: async () => {
      await sql`select 1`;
    },
    // TODO(phase-5): probe pg-boss — queue depth, oldest pending job age.
    pingQueue: async () => ({
      status: "not_configured",
      detail: "pg-boss worker lands in phase 5",
    }),
    // TODO(phase-5): count mailboxes by status; degraded if any token is stale.
    pingMailboxes: async () => ({
      status: "not_configured",
      detail: "gmail mailboxes land in phase 5",
    }),
  });

  // 200 while degraded so a load balancer does not pull the app for a queue
  // hiccup. Only a hard `error` (database unreachable) fails the probe.
  return NextResponse.json(report, {
    status: report.status === "error" ? 503 : 200,
    headers: { "cache-control": "no-store" },
  });
}
