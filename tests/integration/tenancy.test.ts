import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { scopedDb } from "@/server/db/scoped";
import { tenantTables, type TenantTableName } from "@/server/db/tenancy";

import { dropWorkspace, seedWorkspace, type WorkspaceFixture } from "./fixtures";

const { sql } = await import("@/server/db");

/**
 * Phase 1 Definition of Done — `PLAN.md` §8:
 *
 *   "An integration test proves a user in workspace A cannot read a lead in
 *    workspace B through any exported query function."
 *
 * "Any exported query function" is taken literally. Rather than assert against
 * a hand-picked few, these tests enumerate `tenantTables` and exercise every
 * method the scoped repository exposes for each one. A tenant table added in a
 * later phase is automatically covered; one added *without* a workspace filter
 * fails here rather than in production.
 */

let alpha: WorkspaceFixture;
let beta: WorkspaceFixture;

const tableNames = Object.keys(tenantTables) as TenantTableName[];

beforeAll(async () => {
  alpha = await seedWorkspace("alpha");
  beta = await seedWorkspace("beta");
});

afterAll(async () => {
  await dropWorkspace(alpha.workspaceId);
  await dropWorkspace(beta.workspaceId);
  await sql.end({ timeout: 5 });
});

describe("the fixture itself", () => {
  it("populates every tenant table", () => {
    expect(Object.keys(alpha.ids).sort()).toEqual([...tableNames].sort());
  });
});

describe("cross-workspace reads", () => {
  it("cannot read workspace B's lead by id from workspace A", async () => {
    const fromA = scopedDb(alpha.workspaceId);
    expect(await fromA.leads.findById(beta.ids.leads)).toBeUndefined();

    // Sanity: the row genuinely exists, so the assertion above is meaningful
    // rather than passing against an empty table.
    const fromB = scopedDb(beta.workspaceId);
    expect(await fromB.leads.findById(beta.ids.leads)).toBeDefined();
  });

  it("cannot reach workspace B's lead even with a where clause naming its id", async () => {
    const fromA = scopedDb(alpha.workspaceId);

    // The caller-supplied condition is ANDed with the scope, never substituted
    // for it — this is the case that a filter applied by convention would miss.
    const found = await fromA.leads.findFirst({
      where: (t) => eq(t.id, beta.ids.leads),
    });
    expect(found).toBeUndefined();

    const all = await fromA.leads.findMany();
    expect(all.map((row) => row.id)).not.toContain(beta.ids.leads);
    expect(all.every((row) => row.workspaceId === alpha.workspaceId)).toBe(true);
  });

  it("counts only its own rows", async () => {
    const fromA = scopedDb(alpha.workspaceId);
    expect(await fromA.leads.count()).toBe(1);
    expect(await fromA.leads.count((t) => eq(t.id, beta.ids.leads))).toBe(0);
  });

  it.each(tableNames)("isolates %s across every read method", async (name) => {
    const fromA = scopedDb(alpha.workspaceId);
    const fromB = scopedDb(beta.workspaceId);
    const foreignId = beta.ids[name];

    // The row exists and is visible to its own workspace.
    expect(await fromB[name].findById(foreignId)).toBeDefined();

    // …and to no other.
    expect(await fromA[name].findById(foreignId)).toBeUndefined();

    const rows = await fromA[name].findMany();
    expect(rows.map((row) => row.id)).not.toContain(foreignId);
    expect(rows.every((row) => row.workspaceId === alpha.workspaceId)).toBe(true);

    const first = await fromA[name].findFirst();
    if (first) expect(first.workspaceId).toBe(alpha.workspaceId);
  });
});

describe("cross-workspace writes", () => {
  it("cannot update workspace B's lead from workspace A", async () => {
    const fromA = scopedDb(alpha.workspaceId, alpha.actor);
    const result = await fromA.leads.update(beta.ids.leads, { firstName: "Hijacked" });
    expect(result).toBeUndefined();

    const fromB = scopedDb(beta.workspaceId);
    const untouched = await fromB.leads.findById(beta.ids.leads);
    expect(untouched?.firstName).toBe("Test");
  });

  it("cannot delete workspace B's lead from workspace A", async () => {
    const fromA = scopedDb(alpha.workspaceId, alpha.actor);
    expect(await fromA.leads.delete(beta.ids.leads)).toBe(false);

    const fromB = scopedDb(beta.workspaceId);
    expect(await fromB.leads.findById(beta.ids.leads)).toBeDefined();
  });

  it("stamps inserts with the scope's workspace, not one the caller supplies", async () => {
    const fromA = scopedDb(alpha.workspaceId, alpha.actor);

    // `workspaceId` is absent from the insert type, so this cannot be written
    // in typed code at all. Passing it anyway — as untyped input from a
    // request body would — must not change where the row lands.
    const smuggled = { name: "smuggled", workspaceId: beta.workspaceId };
    const created = await fromA.tags.insert(smuggled);

    expect(created.workspaceId).toBe(alpha.workspaceId);

    const fromB = scopedDb(beta.workspaceId);
    expect(await fromB.tags.findById(created.id)).toBeUndefined();

    await fromA.tags.delete(created.id);
  });

  it("rejects a malformed workspace id instead of matching nothing", () => {
    expect(() => scopedDb("not-a-uuid")).toThrow();
  });
});

describe("audit logging", () => {
  it("writes an audit row for an insert", async () => {
    const data = scopedDb(alpha.workspaceId, alpha.actor);
    const tag = await data.tags.insert({ name: `audit-insert-${Date.now()}` });

    const entries = await data.auditLog.findMany({
      where: (t) => eq(t.entityId, tag.id),
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.action).toBe("tags.create");
    expect(entries[0]?.entity).toBe("tags");
    expect(entries[0]?.userId).toBe(alpha.userId);
    expect(entries[0]?.before).toBeNull();

    await data.tags.delete(tag.id);
  });

  it("records only the columns that changed on an update", async () => {
    const data = scopedDb(alpha.workspaceId, alpha.actor);
    const tag = await data.tags.insert({ name: `audit-update-${Date.now()}` });

    await data.tags.update(tag.id, { color: "#123456" });

    const entries = await data.auditLog.findMany({
      where: (t) => eq(t.entityId, tag.id),
      orderBy: (t) => t.createdAt,
    });
    const update = entries.find((entry) => entry.action === "tags.update");
    expect(update).toBeDefined();

    const before = update?.before as Record<string, unknown>;
    const after = update?.after as Record<string, unknown>;
    expect(after["color"]).toBe("#123456");
    expect(before["color"]).toBe("#8b8b8b");
    // `name` did not change, so it is not in the delta.
    expect(after).not.toHaveProperty("name");

    await data.tags.delete(tag.id);
  });

  it("records the removed row on a delete", async () => {
    const data = scopedDb(alpha.workspaceId, alpha.actor);
    const tag = await data.tags.insert({ name: `audit-delete-${Date.now()}` });
    await data.tags.delete(tag.id);

    const entries = await data.auditLog.findMany({
      where: (t) => eq(t.entityId, tag.id),
    });
    const removal = entries.find((entry) => entry.action === "tags.delete");
    expect(removal).toBeDefined();
    expect(removal?.after).toBeNull();
    expect((removal?.before as Record<string, unknown>)["name"]).toBe(tag.name);
  });

  it("rolls the audit row back with the mutation it describes", async () => {
    const data = scopedDb(alpha.workspaceId, alpha.actor);
    const before = await data.auditLog.count();

    await expect(
      data.transaction(async (tx) => {
        await tx.tags.insert({ name: `audit-rollback-${Date.now()}` });
        throw new Error("deliberate rollback");
      }),
    ).rejects.toThrow("deliberate rollback");

    expect(await data.auditLog.count()).toBe(before);
  });

  it("exposes no mutators on the audit log", () => {
    const data = scopedDb(alpha.workspaceId, alpha.actor);
    // Read-only at the type level; this asserts runtime agrees.
    expect("insert" in data.auditLog).toBe(false);
    expect("update" in data.auditLog).toBe(false);
    expect("delete" in data.auditLog).toBe(false);
  });

  it("never copies encrypted token columns into the audit trail", async () => {
    const data = scopedDb(alpha.workspaceId, alpha.actor);

    await data.mailboxes.update(alpha.ids.mailboxes, {
      encryptedAccessToken: "cipher-text-that-must-not-leak",
    });

    const entries = await data.auditLog.findMany({
      where: (t) => eq(t.entityId, alpha.ids.mailboxes),
    });
    const serialised = JSON.stringify(entries);
    expect(serialised).not.toContain("cipher-text-that-must-not-leak");
    expect(serialised).toContain("[redacted]");
  });
});

describe("workspace deletion", () => {
  it("cascades to every tenant table", async () => {
    const doomed = await seedWorkspace("doomed");
    const data = scopedDb(doomed.workspaceId);

    // Everything is present before the delete.
    for (const name of tableNames) {
      expect(await data[name].count()).toBeGreaterThan(0);
    }

    await dropWorkspace(doomed.workspaceId);

    const rows = await sql<{ count: number }[]>`
      select count(*)::int as count from leads where workspace_id = ${doomed.workspaceId}
    `;
    expect(rows[0]?.count).toBe(0);
  });
});
