import { NextResponse } from "next/server";

import { pingDatabase } from "@/server/db";
import { mailboxHealthSummary } from "@/server/db/queries/sending";
import { latestHeartbeat } from "@/server/db/queries/worker";
import { buildHealthReport } from "@/server/health";
import { pingQueue } from "@/server/jobs/queue";
import { describeWorker } from "@/server/worker-health";

// Never cached, never prerendered — a stale health check is worse than none.
export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET() {
  const report = await buildHealthReport({
    pingDatabase,

    /**
     * Whether the app can reach pg-boss — and nothing more.
     *
     * Worth stating because this check was read as more than it is. `up` here
     * means the queue's tables answered a query from *this* process. It says
     * nothing about whether any worker is consuming what is in them, which is
     * why `pingWorker` below exists and why it is a separate component rather
     * than folded into this one.
     */
    pingQueue: async () => {
      const result = await pingQueue();
      return result.ok
        ? { status: "up" }
        : {
            status: "down",
            detail: result.error ?? "the queue could not be reached",
          };
    },

    /**
     * Whether a worker process is alive.
     *
     * The worker has no HTTP listener by design (`fly.toml`), so its heartbeat
     * row is the only thing that can answer this. `describeWorker` holds the
     * staleness rule and the wording.
     */
    pingWorker: async () => describeWorker(await latestHeartbeat(), new Date()),

    /**
     * Mailbox health, and only the part a probe can answer.
     *
     * `degraded` rather than `down` when a mailbox is unhealthy: the app is
     * serving fine and a load balancer must not pull it because one operator's
     * Gmail grant expired. §2 asks the probe to *report* mailbox status, not to
     * treat it as liveness.
     *
     * "No mailboxes at all" is `not_configured`, not a failure — that is a
     * fresh deployment before anyone has connected one.
     */
    pingMailboxes: async () => {
      const summary = await mailboxHealthSummary();

      if (summary.total === 0) {
        return { status: "not_configured", detail: "no mailboxes connected" };
      }
      if (summary.healthy === 0) {
        return {
          status: "degraded",
          detail: `no healthy mailbox: ${summary.disconnected} disconnected, ${summary.degraded} degraded`,
        };
      }
      if (summary.disconnected > 0 || summary.degraded > 0) {
        return {
          status: "degraded",
          detail: `${summary.healthy} of ${summary.total} mailboxes healthy`,
        };
      }
      return { status: "up" };
    },
  });

  // 200 while degraded so a load balancer does not pull the app for a queue
  // hiccup. Only a hard `error` fails the probe, and `rollUp` in `health.ts`
  // reserves that for the database — the one component whose loss a restart
  // could plausibly fix. Everything else colours the body instead.
  return NextResponse.json(report, {
    status: report.status === "error" ? 503 : 200,
    headers: { "cache-control": "no-store" },
  });
}
