import { describe, expect, it, vi } from "vitest";

import type { HunterClient, HunterVerification } from "@/server/clients/hunter";

import { createHunterVerifier, mapHunterStatus } from "./hunter";

function client(data: HunterVerification | (() => never)): HunterClient {
  return {
    domainSearch: vi.fn(async () => ({})),
    verify: vi.fn(async () => (typeof data === "function" ? data() : data)),
    account: vi.fn(async () => ({})),
    discover: vi.fn(async () => []),
  };
}

describe("mapHunterStatus", () => {
  it("maps Hunter's verdicts onto the schema's email_status", () => {
    expect(mapHunterStatus({ status: "valid" }).status).toBe("valid");
    expect(mapHunterStatus({ status: "invalid" }).status).toBe("invalid");
    expect(mapHunterStatus({ status: "disposable" }).status).toBe("invalid");
    expect(mapHunterStatus({ status: "webmail" }).status).toBe("risky");
    expect(mapHunterStatus({ status: "unknown" }).status).toBe("unverified");
  });

  it("answers catch_all, which the free DNS verifier never can", () => {
    expect(mapHunterStatus({ status: "accept_all" }).status).toBe("catch_all");
  });

  it("falls back to the older three-way result when status is absent", () => {
    expect(mapHunterStatus({ result: "deliverable" }).status).toBe("valid");
    expect(mapHunterStatus({ result: "undeliverable" }).status).toBe("invalid");
    expect(mapHunterStatus({ result: "risky" }).status).toBe("risky");
  });

  it("claims nothing about a status it does not recognise", () => {
    const mapped = mapHunterStatus({ status: "something_new" });
    expect(mapped.status).toBe("unverified");
    expect(mapped.reason).toMatch(/does not recognise/);
  });
});

describe("hunterVerifier.verify", () => {
  it("rejects a malformed address without spending a credit", async () => {
    const stub = client({ status: "valid" });
    const result = await createHunterVerifier({ client: stub }).verify("not-an-address");

    expect(result.status).toBe("invalid");
    expect(stub.verify).not.toHaveBeenCalled();
  });

  it("returns unverified rather than throwing when Hunter is unreachable", async () => {
    // The interface's rule: an exhausted quota degrades the confidence of an
    // import, it does not fail it.
    const stub = client(() => {
      throw new Error("429 rate limited");
    });

    const result = await createHunterVerifier({ client: stub }).verify("a@meridian.dev");

    expect(result.status).toBe("unverified");
    expect(result.reason).toMatch(/429/);
    expect(result.provider).toBe("hunter");
  });

  it("calls a blocked probe risky, not invalid", async () => {
    // Calling a live mailbox invalid is the expensive mistake — the lead is
    // dropped and never re-imported.
    const result = await createHunterVerifier({
      client: client({ status: "unknown", block: true }),
    }).verify("a@meridian.dev");

    expect(result.status).toBe("risky");
  });

  it("calls a disposable address invalid whatever the status says", async () => {
    const result = await createHunterVerifier({
      client: client({ status: "valid", disposable: true }),
    }).verify("a@mailinator.com");

    expect(result.status).toBe("invalid");
  });

  it("normalises the address before sending it", async () => {
    const stub = client({ status: "valid" });
    await createHunterVerifier({ client: stub }).verify("  Asha@Meridian.dev ");

    expect(stub.verify).toHaveBeenCalledWith("asha@meridian.dev", undefined);
  });
});
