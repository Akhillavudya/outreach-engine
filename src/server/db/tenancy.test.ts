import { describe, expect, it } from "vitest";

import {
  readOnlyTenantTables,
  tenantTables,
  type TenantInsert,
  type TenantRow,
  type TenantUpdate,
} from "./tenancy";

/**
 * Guards on the tenancy registry.
 *
 * The type assertions below are the important half, and they are checked by
 * `npm run typecheck` rather than at runtime — `tsc` covers this file, so a
 * regression fails the build even though nothing here executes.
 *
 * They exist because of a real defect: writing `TenantInsert` as
 * `Omit<InferInsertModel<TenantTableMap[K]>, "workspaceId">` type-checks fine
 * on its own but collapses to just the NOT NULL columns without defaults, so
 * every nullable column becomes unassignable. Tests that only run queries do
 * not catch it — the SQL is identical either way.
 */

describe("tenant table registry", () => {
  it("gives every registered table a workspaceId and an id column", () => {
    for (const [name, table] of Object.entries(tenantTables)) {
      expect(table, `${name} must expose workspaceId`).toHaveProperty("workspaceId");
      expect(table, `${name} must expose id`).toHaveProperty("id");
    }
  });

  it("registers every read-only table", () => {
    for (const name of readOnlyTenantTables) {
      expect(Object.keys(tenantTables)).toContain(name);
    }
  });

  it("excludes tables that cannot be workspace-scoped", () => {
    // `workspaces` is the tenant; the others are addressed before a workspace
    // is known. Registering any of them would be a bug, not an omission.
    const names = Object.keys(tenantTables);
    expect(names).not.toContain("workspaces");
    expect(names).not.toContain("accounts");
    expect(names).not.toContain("sessions");
    expect(names).not.toContain("verificationTokens");
    expect(names).not.toContain("webhookEvents");
  });
});

describe("derived row types", () => {
  it("keeps nullable and defaulted columns assignable on insert", () => {
    // `source` and `consentBasis` are the only NOT NULL columns without a
    // default. If the type collapses, everything else below stops compiling.
    const lead: TenantInsert<"leads"> = {
      source: "manual",
      consentBasis: "legitimate_interest",
      firstName: "Ada",
      lastName: null,
      email: "ada@example.com",
      companyId: null,
      score: 3,
      doNotContact: false,
      notes: null,
    };
    expect(lead.firstName).toBe("Ada");
  });

  it("omits workspaceId from the insert type", () => {
    const smuggled: TenantInsert<"tags"> = {
      name: "x",
      // @ts-expect-error workspaceId is supplied by the scope, never the caller.
      workspaceId: crypto.randomUUID(),
    };
    expect(smuggled.name).toBe("x");
  });

  it("omits id from the update type", () => {
    // @ts-expect-error a row's identity is not a column the caller may change.
    const reassigned: TenantUpdate<"tags"> = { id: crypto.randomUUID() };
    expect(reassigned).toBeTypeOf("object");
  });

  it("makes every update field optional", () => {
    const empty: TenantUpdate<"leads"> = {};
    const partial: TenantUpdate<"leads"> = { stage: "contacted" };
    expect(empty).toEqual({});
    expect(partial.stage).toBe("contacted");
  });

  it("keeps workspaceId on the row type read back", () => {
    // Reads return the column — the isolation tests assert against it.
    const row: Pick<TenantRow<"leads">, "workspaceId" | "id"> = {
      id: crypto.randomUUID(),
      workspaceId: crypto.randomUUID(),
    };
    expect(row.workspaceId).toBeTypeOf("string");
  });
});
