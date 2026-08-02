import { describe, expect, it } from "vitest";

import { buildHealthReport, type HealthDeps } from "./health";

const ok: HealthDeps = {
  pingDatabase: async () => {},
  pingQueue: async () => ({ status: "up" }),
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
