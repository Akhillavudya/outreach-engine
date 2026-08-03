import { describe, expect, it } from "vitest";

import { companyKey, isUniqueViolation } from "./repository";

/**
 * `isUniqueViolation` is the §0 rule 7 idempotency mechanism, and it guards
 * eight `catch` blocks: re-importing a company, re-creating a tag, re-inserting
 * a lead that raced another import. Every one of them turns a conflict into a
 * read of the winning row.
 *
 * It was silently broken until Phase 3, and the way it broke is the reason this
 * file exists. Drizzle wraps the driver's error, so the SQLSTATE sits on
 * `cause` rather than on the error the `catch` receives — and because every
 * caller pre-checks before inserting, the constraint only fires under real
 * concurrency. The predicate returned false, the fallback rethrew, and nothing
 * in ordinary use ever went down that path to notice.
 */

/** What `postgres` throws. */
function driverError(code: string): Error & { code: string } {
  return Object.assign(new Error("duplicate key value violates unique constraint"), {
    code,
  });
}

/** What Drizzle hands the caller: its own error with the driver's on `cause`. */
function wrapped(cause: unknown): Error {
  return new Error("Failed query: insert into …", { cause });
}

describe("isUniqueViolation", () => {
  it("recognises the driver's error directly", () => {
    expect(isUniqueViolation(driverError("23505"))).toBe(true);
  });

  it("recognises it through Drizzle's wrapper", () => {
    // The regression. Without walking `cause`, this is `false` and every
    // conflict-recovery path in the importer rethrows instead of recovering.
    expect(isUniqueViolation(wrapped(driverError("23505")))).toBe(true);
  });

  it("recognises it through more than one layer of wrapping", () => {
    expect(isUniqueViolation(wrapped(wrapped(driverError("23505"))))).toBe(true);
  });

  it("does not treat other database errors as conflicts", () => {
    // 23503 is a foreign-key violation and 23502 a not-null violation. Both are
    // real bugs that must propagate, not be swallowed as "already exists".
    expect(isUniqueViolation(driverError("23503"))).toBe(false);
    expect(isUniqueViolation(wrapped(driverError("23502")))).toBe(false);
  });

  it("is false for anything that is not an error", () => {
    expect(isUniqueViolation(null)).toBe(false);
    expect(isUniqueViolation(undefined)).toBe(false);
    expect(isUniqueViolation("23505")).toBe(false);
    expect(isUniqueViolation(new Error("something else"))).toBe(false);
  });

  it("terminates on a cause chain that points at itself", () => {
    // A self-referential `cause` would hang the request rather than fail it,
    // which is a worse outcome than the error it was trying to classify.
    const looped: { cause?: unknown } = {};
    looped.cause = looped;
    expect(isUniqueViolation(looped)).toBe(false);
  });
});

describe("companyKey", () => {
  it("prefers the domain, because that is what §4 makes unique", () => {
    expect(companyKey({ name: "Acme", domain: "acme.test" } as never)).toBe("acme.test");
  });

  it("falls back to the name when there is no domain", () => {
    expect(companyKey({ name: "Acme", domain: null } as never)).toBe("name:acme");
  });

  it("is null when there is nothing to key on", () => {
    expect(companyKey(null)).toBeNull();
    expect(companyKey({ name: null, domain: null } as never)).toBeNull();
  });
});
