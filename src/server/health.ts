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
  /** Phase 5 replaces this with a real pg-boss queue-depth check. */
  pingQueue: () => Promise<Omit<ComponentHealth, "latencyMs">>;
  /** Phase 5 replaces this with mailbox token/health status. */
  pingMailboxes: () => Promise<Omit<ComponentHealth, "latencyMs">>;
}

function rollUp(components: HealthReport["components"]): HealthReport["status"] {
  const statuses = Object.values(components).map((c) => c.status);
  if (statuses.includes("down")) return "error";
  if (statuses.includes("degraded")) return "degraded";
  return "ok";
}

export async function buildHealthReport(deps: HealthDeps): Promise<HealthReport> {
  const [database, queue, mailboxes] = await Promise.all([
    probe("database", async () => {
      await deps.pingDatabase();
      return { status: "up" as const };
    }),
    probe("queue", deps.pingQueue),
    probe("mailboxes", deps.pingMailboxes),
  ]);

  const components = { database, queue, mailboxes };
  return {
    status: rollUp(components),
    version: process.env.npm_package_version ?? "0.0.0",
    uptimeSeconds: Math.round(process.uptime()),
    checkedAt: new Date().toISOString(),
    components,
  };
}
