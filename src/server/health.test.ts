import { describe, expect, it } from "vitest";

import { buildHealthReport, type HealthDeps } from "./health";

const ok: HealthDeps = {
  pingDatabase: async () => {},
  pingQueue: async () => ({ status: "up" }),
  pingWorker: async () => ({ status: "up" }),
  pingMailboxes: async () => ({ status: "up" }),
};

describe("buildHealthReport", () => {
  it("reports ok when every component is up", async () => {
    const report = await buildHealthReport(ok);

    expect(report.status).toBe("ok");
    expect(report.components.database.status).toBe("up");
    expect(report.components.database.latencyMs).toBeGreaterThanOrEqual(0);
    expect(Date.parse(report.checkedAt)).not.toBeNaN();
  });

  it("treats a not_configured component as healthy overall", async () => {
    const report = await buildHealthReport({
      ...ok,
      pingQueue: async () => ({ status: "not_configured", detail: "phase 5" }),
    });

    expect(report.status).toBe("ok");
    expect(report.components.queue.detail).toBe("phase 5");
  });

  it("degrades without erroring when a component is degraded", async () => {
    const report = await buildHealthReport({
      ...ok,
      pingMailboxes: async () => ({ status: "degraded", detail: "token expiring" }),
    });

    expect(report.status).toBe("degraded");
  });

  it("maps a thrown probe to a down component instead of propagating", async () => {
    const report = await buildHealthReport({
      ...ok,
      pingDatabase: async () => {
        throw new Error("ECONNREFUSED 127.0.0.1:5433");
      },
    });

    expect(report.status).toBe("error");
    expect(report.components.database.status).toBe("down");
    expect(report.components.database.detail).toContain("ECONNREFUSED");
  });

  /**
   * Phase 10. The route turns `error` into a 503, which tells a platform to
   * take the instance out of service — so only a fault that *replacing the
   * instance would fix* may produce one.
   */
  describe("what may fail the probe", () => {
    it("degrades rather than errors when only the queue is down", async () => {
      const report = await buildHealthReport({
        ...ok,
        pingQueue: async () => ({ status: "down", detail: "pg-boss is not installed" }),
      });

      // The exact state of a correct, brand new deployment whose worker has not
      // started yet. Reporting `error` here would keep it from ever getting
      // traffic, over a fault that is not in the app at all.
      expect(report.status).toBe("degraded");
      expect(report.components.queue.status).toBe("down");
    });

    it("degrades rather than errors when no mailbox is reachable", async () => {
      const report = await buildHealthReport({
        ...ok,
        pingMailboxes: async () => ({ status: "down", detail: "grant revoked" }),
      });

      expect(report.status).toBe("degraded");
    });

    /**
     * The regression this component was added for.
     *
     * A worker that has been dead for a month must not read as healthy, and the
     * queue check cannot say so — it only ever asserted that the app could reach
     * pg-boss, which stayed true the whole time nothing was consuming jobs.
     */
    it("degrades when the worker is down even though the queue is reachable", async () => {
      const report = await buildHealthReport({
        ...ok,
        pingQueue: async () => ({ status: "up" }),
        pingWorker: async () => ({
          status: "down",
          detail: "no worker heartbeat for 31d",
        }),
      });

      expect(report.status).toBe("degraded");
      expect(report.components.worker.status).toBe("down");
      expect(report.components.queue.status).toBe("up");
    });

    it("errors only when the database is down", async () => {
      const report = await buildHealthReport({
        ...ok,
        pingDatabase: async () => {
          throw new Error("ECONNREFUSED");
        },
        pingQueue: async () => ({ status: "up" }),
      });

      expect(report.status).toBe("error");
    });
  });

  it("times out a hanging probe rather than blocking the endpoint", async () => {
    const report = await buildHealthReport({
      ...ok,
      pingDatabase: () => new Promise<void>(() => {}),
    });

    expect(report.components.database.status).toBe("down");
    expect(report.components.database.detail).toMatch(/timed out/);
    // Other probes still complete, so the operator sees a full picture.
    expect(report.components.queue.status).toBe("up");
  }, 10_000);
});
