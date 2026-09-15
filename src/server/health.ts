import "server-only";

/**
 * Health probe logic, kept out of the route handler so it is unit-testable
 * without spinning up Next.
 *
 * Design rule: a probe never throws and never hangs. Every check is wrapped in
 * a timeout and maps failure to a `down` component with a human-readable
 * reason — a health endpoint that 500s tells the operator nothing.
 */

export type ComponentStatus = "up" | "degraded" | "down" | "not_configured";

export interface ComponentHealth {
  status: ComponentStatus;
  /** Round-trip time of the probe, milliseconds. */
  latencyMs: number | null;
  /** Present only when status is not `up`. Safe to show the operator. */
  detail?: string;
}

export interface HealthReport {
  status: "ok" | "degraded" | "error";
  version: string;
  uptimeSeconds: number;
  checkedAt: string;
  components: {
    database: ComponentHealth;
    queue: ComponentHealth;
    /**
     * Whether a worker process is alive — not whether the queue is reachable.
     *
     * These are different questions and the difference cost a month of silence:
     * `queue` was `up` (the app could reach pg-boss) throughout a period when
     * nothing was consuming jobs. See `src/server/worker-health.ts`.
     */
    worker: ComponentHealth;
    mailboxes: ComponentHealth;
  };
}

const PROBE_TIMEOUT_MS = 2_000;

/** Resolves to a rejection if `promise` has not settled within `ms`. */
async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} probe timed out`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function probe(
  label: string,
  fn: () => Promise<Omit<ComponentHealth, "latencyMs">>,
): Promise<ComponentHealth> {
  const started = performance.now();
  try {
    const result = await withTimeout(fn(), PROBE_TIMEOUT_MS, label);
    return { ...result, latencyMs: Math.round(performance.now() - started) };
  } catch (error) {
    return {
      status: "down",
      latencyMs: Math.round(performance.now() - started),
      detail: error instanceof Error ? error.message : `${label} probe failed`,
    };
  }
}

export interface HealthDeps {
  pingDatabase: () => Promise<void>;
  /**
   * Whether the *app* can talk to pg-boss. Nothing more — in particular, not
   * whether any worker is draining the queue. `pingWorker` answers that.
   */
  pingQueue: () => Promise<Omit<ComponentHealth, "latencyMs">>;
  /** Freshness of the worker's heartbeat row. */
  pingWorker: () => Promise<Omit<ComponentHealth, "latencyMs">>;
  /** Mailbox token/health status, summarised across the deployment. */
  pingMailboxes: () => Promise<Omit<ComponentHealth, "latencyMs">>;
}

/**
 * Which components can fail the probe, as opposed to merely colouring it.
 *
 * Only the database. The route turns `error` into a 503, and a 503 is an
 * instruction to a platform to take the instance out of service — so the
 * question this function answers is not "is anything wrong" but "would
 * replacing this instance help".
 *
 * The queue answers no. If pg-boss is unreachable the app still renders every
 * screen, still imports leads, still shows the inbox; restarting it changes
 * nothing, because the fault is in the worker or in pg-boss's own schema. A
 * fresh deployment is the case that makes this concrete: before the worker has
 * ever started, the queue tables do not exist and the probe says "pg-boss is
 * not installed" — a brand new, entirely correct deployment would otherwise
 * report itself dead and never receive traffic.
 *
 * Mailboxes answer no even more clearly, and `mailboxHealthSummary` in the
 * route already caps them at `degraded` for the reason stated there: one
 * operator's expired Gmail grant is not a reason to pull the application.
 *
 * The worker answers no for the same reason and more sharply: it is a different
 * process on a different host. Restarting the app cannot bring it back, and
 * 503ing the app because the worker died would take the operator's console away
 * at the exact moment they need it to see that the worker died.
 *
 * A down queue or a down worker is still serious — nothing sends while either is
 * down. Both are reported as `degraded`, which is visible in the body, on
 * `/settings`, and is the first thing `docs/RUNBOOK.md` tells the operator to
 * look at. Loud, but not fatal.
 */
const FATAL_COMPONENTS = ["database"] as const;

function rollUp(components: HealthReport["components"]): HealthReport["status"] {
  for (const name of FATAL_COMPONENTS) {
    if (components[name].status === "down") return "error";
  }

  const statuses = Object.values(components).map((c) => c.status);
  if (statuses.includes("down") || statuses.includes("degraded")) return "degraded";
  return "ok";
}

export async function buildHealthReport(deps: HealthDeps): Promise<HealthReport> {
  const [database, queue, worker, mailboxes] = await Promise.all([
    probe("database", async () => {
      await deps.pingDatabase();
      return { status: "up" as const };
    }),
    probe("queue", deps.pingQueue),
    probe("worker", deps.pingWorker),
    probe("mailboxes", deps.pingMailboxes),
  ]);

  const components = { database, queue, worker, mailboxes };
  return {
    status: rollUp(components),
    version: process.env.npm_package_version ?? "0.0.0",
    uptimeSeconds: Math.round(process.uptime()),
    checkedAt: new Date().toISOString(),
    components,
  };
}
