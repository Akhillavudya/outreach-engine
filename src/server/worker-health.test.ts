import { describe, expect, it } from "vitest";

import { describeWorker, WORKER_STALE_AFTER_MS } from "./worker-health";

/**
 * The regression these tests pin down.
 *
 * The Fly worker died on 15 August and nothing reported it until 14 September.
 * `/api/health` said `queue: up` throughout, which was true and useless: it
 * asserts that the *app* can reach pg-boss, never that anything is draining it.
 * Meanwhile every enrolment sat unclaimed in `pgboss.job`.
 *
 * So the cases below are not about a function's edges. They are about whether a
 * month of silence is reported as a month of silence.
 */

const now = new Date("2026-09-14T12:00:00Z");
const ago = (ms: number): Date => new Date(now.getTime() - ms);

const beat = (beatAt: Date): { instanceId: string; region: string | null; beatAt: Date } =>
  ({ instanceId: "1857xyz", region: "bom", beatAt });

describe("describeWorker", () => {
  it("is up while the heartbeat is fresh", () => {
    expect(describeWorker(beat(ago(10_000)), now).status).toBe("up");
  });

  it("tolerates a missed beat rather than crying wolf", () => {
    // One interval late. The window is four wide precisely so a slow write, a
    // redeploy gap or a little clock skew is not an incident.
    const result = describeWorker(beat(ago(45_000)), now);
    expect(result.status).toBe("up");
  });

  it("is down once the heartbeat stops moving", () => {
    const result = describeWorker(beat(ago(WORKER_STALE_AFTER_MS + 1_000)), now);
    expect(result.status).toBe("down");
  });

  it("reports a month of silence as a month, not merely as down", () => {
    const result = describeWorker(beat(ago(30 * 24 * 60 * 60 * 1_000)), now);

    expect(result.status).toBe("down");
    // The age is the diagnosis. "worker: down" would have said far less than
    // "no worker heartbeat for 30d" on the morning this was found.
    expect(result.detail).toContain("30d");
    expect(result.detail).toContain("nothing is running them");
  });

  it("names the instance and region of a worker that stopped", () => {
    const result = describeWorker(beat(ago(60 * 60 * 1_000)), now);
    expect(result.detail).toContain("1857xyz");
    expect(result.detail).toContain("bom");
  });

  /**
   * A deployment whose worker has never run is not broken, it is new. Reporting
   * it as `down` would put a red component on every fresh install — and a probe
   * that is red when nothing is wrong is a probe people stop reading, which is
   * the habit that let the real outage go unnoticed.
   */
  it("treats a deployment with no worker yet as not_configured", () => {
    const result = describeWorker(null, now);
    expect(result.status).toBe("not_configured");
    expect(result.detail).toContain("has ever checked in");
  });

  it("calls out a clock skew instead of silently trusting a future beat", () => {
    const future = new Date(now.getTime() + WORKER_STALE_AFTER_MS + 60_000);
    const result = describeWorker(beat(future), now);

    expect(result.status).toBe("degraded");
    expect(result.detail).toContain("clock");
  });
});
