import { describe, expect, it, vi } from "vitest";

import { createDnsVerifier } from "./dns";

/**
 * Hermetic: the resolver is injected, so `npm run test` never touches the
 * network (`docs/DECISIONS.md` D6).
 *
 * The interesting assertions are the negative ones. This verifier's whole
 * contract is that it proves an address *cannot* receive mail and never claims
 * the opposite — a `valid` verdict that overstated itself would be worse than
 * no verification at all, because the operator would trust it.
 */

const withMx = (exchange = "mx.example.com") =>
  createDnsVerifier({ lookupMx: async () => [{ exchange }] });

function notFound(): never {
  const error = new Error("queryMx ENOTFOUND") as NodeJS.ErrnoException;
  error.code = "ENOTFOUND";
  throw error;
}

describe("createDnsVerifier", () => {
  it("is always configured — it needs no key or account", () => {
    expect(withMx().availability()).toEqual({ configured: true });
  });

  it("marks a domain with an MX record as valid, and says the mailbox is unproven", async () => {
    const result = await withMx().verify("jane@example.com");
    expect(result.status).toBe("valid");
    expect(result.reason).toContain("not probed");
  });

  it("marks a role address as risky rather than valid", async () => {
    const result = await withMx().verify("info@example.com");
    expect(result.status).toBe("risky");
  });

  it("marks a non-existent domain as invalid", async () => {
    const verifier = createDnsVerifier({ lookupMx: notFound, lookupAddress: notFound });
    const result = await verifier.verify("jane@does-not-exist.example");
    expect(result.status).toBe("invalid");
    expect(result.reason).toContain("does not exist");
  });

  it("falls back to an A record when there is no MX — RFC 5321 §5.1", async () => {
    const verifier = createDnsVerifier({
      lookupMx: async () => [],
      lookupAddress: async () => ["203.0.113.1"],
    });
    expect((await verifier.verify("jane@example.com")).status).toBe("valid");
  });

  it("is invalid when there is neither an MX nor an A record", async () => {
    const verifier = createDnsVerifier({
      lookupMx: async () => [],
      lookupAddress: async () => [],
    });
    expect((await verifier.verify("jane@example.com")).status).toBe("invalid");
  });

  it("rejects a disposable-inbox domain without a lookup", async () => {
    const lookupMx = vi.fn(async () => [{ exchange: "mx" }]);
    const verifier = createDnsVerifier({ lookupMx });
    const result = await verifier.verify("someone@mailinator.com");
    expect(result.status).toBe("invalid");
    expect(lookupMx).not.toHaveBeenCalled();
  });

  it("rejects a malformed address without a lookup", async () => {
    const lookupMx = vi.fn(async () => [{ exchange: "mx" }]);
    const verifier = createDnsVerifier({ lookupMx });
    expect((await verifier.verify("not-an-email")).status).toBe("invalid");
    expect(lookupMx).not.toHaveBeenCalled();
  });

  it("returns unverified — never invalid — when the resolver itself fails", async () => {
    // A SERVFAIL is our problem, not the address's. Calling it `invalid` would
    // suppress a perfectly good prospect because of a local DNS outage.
    const verifier = createDnsVerifier({
      lookupMx: async () => {
        const error = new Error("queryMx ESERVFAIL") as NodeJS.ErrnoException;
        error.code = "ESERVFAIL";
        throw error;
      },
    });
    expect((await verifier.verify("jane@example.com")).status).toBe("unverified");
  });

  it("returns unverified rather than hanging when the lookup times out", async () => {
    const verifier = createDnsVerifier({
      timeoutMs: 10,
      lookupMx: (_domain, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    });
    expect((await verifier.verify("jane@example.com")).status).toBe("unverified");
  });

  it("caches per domain, so a file of one company costs one lookup", async () => {
    const lookupMx = vi.fn(async () => [{ exchange: "mx.example.com" }]);
    const verifier = createDnsVerifier({ lookupMx });

    await verifier.verify("a@example.com");
    await verifier.verify("b@example.com");
    await verifier.verify("c@other.com");

    expect(lookupMx).toHaveBeenCalledTimes(2);
  });

  it("never returns catch_all — detecting it would need an SMTP probe", async () => {
    const statuses = await Promise.all(
      ["jane@example.com", "info@example.com"].map(
        async (email) => (await withMx().verify(email)).status,
      ),
    );
    expect(statuses).not.toContain("catch_all");
  });
});
