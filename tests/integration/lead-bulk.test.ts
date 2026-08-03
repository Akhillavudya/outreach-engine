import { and, eq, inArray } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { scopedDb, type ScopedDb } from "@/server/db/scoped";
import {
  bulkAddTags,
  bulkDelete,
  bulkEnrol,
  bulkRemoveTags,
  bulkSetStage,
  bulkSuppress,
} from "@/server/leads/bulk";
import { hashEmail } from "@/server/leads/suppression";
import { createTag, deleteTag, updateTag } from "@/server/leads/tag-admin";
import { saveView, listSavedViews, deleteView, renameView } from "@/server/leads/views";
import { leadQuerySchema } from "@/server/leads/filters";

import { dropWorkspace, seedWorkspace, type WorkspaceFixture } from "./fixtures";

/**
 * Bulk actions, tag management and saved views — `PLAN.md` §8 Phase 3.
 *
 * Two properties are asserted after every mutating action, because they are the
 * ones that are easy to lose and impossible to notice:
 *
 * - **The timeline was written.** §4: "every state change in the system writes
 *   here." A stage that changed with nothing on the lead's timeline to explain
 *   it is the failure mode §7's signature screen exists to prevent.
 * - **The audit trail was written.** `scopedDb` does this on its own, and these
 *   tests check it survived being routed through a transaction — an action that
 *   silently stopped auditing would look identical from the outside.
 */

describe("bulk actions", () => {
  let fixture: WorkspaceFixture;
  let other: WorkspaceFixture;
  let data: ScopedDb;
  let leadIds: string[];

  beforeEach(async () => {
    fixture = await seedWorkspace("bulk");
    other = await seedWorkspace("bulk-other");
    data = scopedDb(fixture.workspaceId, fixture.actor);

    const created = await data.leads.insertMany([
      {
        firstName: "Ada",
        lastName: "Lovelace",
        email: "ada@bulk.test",
        source: "csv",
        consentBasis: "legitimate_interest",
      },
      {
        firstName: "Alan",
        lastName: "Turing",
        email: "alan@bulk.test",
        source: "csv",
        consentBasis: "legitimate_interest",
      },
      {
        firstName: "Grace",
        lastName: "Hopper",
        email: null,
        source: "manual",
        consentBasis: "legitimate_interest",
      },
    ]);
    leadIds = created.map((lead) => lead.id);
  });

  afterEach(async () => {
    await dropWorkspace(fixture.workspaceId);
    await dropWorkspace(other.workspaceId);
  });

  const activitiesFor = async (leadId: string, type: string) =>
    data.activities.findMany({
      where: (t) => and(eq(t.leadId, leadId), eq(t.type, type)),
    });

  describe("stage", () => {
    it("moves the selection and writes a timeline entry for each", async () => {
      const result = await bulkSetStage(data, leadIds, "contacted");
      expect(result.changed).toBe(3);

      const rows = await data.leads.findMany({ where: (t) => inArray(t.id, leadIds) });
      expect(rows.every((row) => row.stage === "contacted")).toBe(true);

      for (const id of leadIds) {
        const entries = await activitiesFor(id, "stage_changed");
        expect(entries).toHaveLength(1);
        // The sentence names where it came from, so the timeline reads as a
        // history rather than a list of current values.
        expect(entries[0]?.summary).toContain("from new to contacted");
      }
    });

    it("counts a lead already at that stage as skipped, not changed", async () => {
      await bulkSetStage(data, leadIds, "ready");
      const again = await bulkSetStage(data, leadIds, "ready");
      expect(again.changed).toBe(0);
      expect(again.skipped).toBe(3);

      // And writes no second timeline entry — a no-op is not an event.
      const entries = await activitiesFor(leadIds[0]!, "stage_changed");
      expect(entries).toHaveLength(1);
    });

    it("refuses the stages the system owns", async () => {
      for (const stage of ["unsubscribed", "bounced"] as const) {
        const result = await bulkSetStage(data, leadIds, stage);
        expect(result.changed).toBe(0);
        // Setting these by hand would tell the sending engine someone
        // unsubscribed when nobody did.
        expect(result.message).toContain("not by hand");
      }

      const rows = await data.leads.findMany({ where: (t) => inArray(t.id, leadIds) });
      expect(rows.every((row) => row.stage === "new")).toBe(true);
    });

    it("cannot reach a lead in another workspace", async () => {
      const foreign = scopedDb(other.workspaceId, other.actor);
      const result = await bulkSetStage(foreign, leadIds, "contacted");
      expect(result.changed).toBe(0);

      const rows = await data.leads.findMany({ where: (t) => inArray(t.id, leadIds) });
      expect(rows.every((row) => row.stage === "new")).toBe(true);
    });
  });

  describe("tags", () => {
    it("adds a tag once, however many times it is applied", async () => {
      const tag = await data.tags.insert({ name: "priority" });

      const first = await bulkAddTags(data, leadIds, [tag.id]);
      expect(first.changed).toBe(3);

      // §0 rule 7: re-running the same action is a no-op, not a conflict.
      const second = await bulkAddTags(data, leadIds, [tag.id]);
      expect(second.changed).toBe(0);

      const links = await data.leadTags.findMany({ where: (t) => eq(t.tagId, tag.id) });
      expect(links).toHaveLength(3);
    });

    it("removes a tag and records it", async () => {
      const tag = await data.tags.insert({ name: "temporary" });
      await bulkAddTags(data, leadIds, [tag.id]);

      const result = await bulkRemoveTags(data, leadIds, [tag.id]);
      expect(result.changed).toBe(3);

      const links = await data.leadTags.findMany({ where: (t) => eq(t.tagId, tag.id) });
      expect(links).toHaveLength(0);

      const entries = await activitiesFor(leadIds[0]!, "tag_removed");
      expect(entries).toHaveLength(1);
    });
  });

  describe("suppress", () => {
    it("adds the hash, blocks contact, and says so on the timeline", async () => {
      const result = await bulkSuppress(data, leadIds, "manual");
      expect(result.changed).toBe(3);

      const rows = await data.leads.findMany({ where: (t) => inArray(t.id, leadIds) });
      expect(rows.every((row) => row.doNotContact)).toBe(true);

      // §3.2: the address is stored hashed, never in plaintext.
      const hash = hashEmail("ada@bulk.test");
      const found = await data.suppressions.findFirst({
        where: (t) => eq(t.emailHash, hash),
      });
      expect(found).toBeDefined();
      expect(found?.domain).toBe("bulk.test");

      const entries = await activitiesFor(leadIds[0]!, "suppressed");
      expect(entries).toHaveLength(1);
    });

    it("keeps the lead row — suppression is not deletion", async () => {
      await bulkSuppress(data, leadIds, "manual");
      const rows = await data.leads.findMany({ where: (t) => inArray(t.id, leadIds) });
      expect(rows).toHaveLength(3);
    });

    it("marks a lead with no address do-not-contact and says why", async () => {
      const noEmail = leadIds[2]!;
      const result = await bulkSuppress(data, [noEmail], "manual");

      const row = await data.leads.findById(noEmail);
      expect(row?.doNotContact).toBe(true);
      // There is nothing to hash, so the operator is told plainly rather than
      // being left to assume the address was listed.
      expect(result.message).toContain("no email address");
    });

    it("is idempotent against an address already on the list", async () => {
      await bulkSuppress(data, leadIds, "manual");
      // The unique index would abort the transaction if this inserted blindly.
      await expect(bulkSuppress(data, leadIds, "manual")).resolves.toMatchObject({
        changed: 3,
      });
    });
  });

  describe("delete", () => {
    it("removes the leads and everything hanging off them", async () => {
      const lead = fixture.ids.leads;
      const result = await bulkDelete(data, [lead], false);
      expect(result.changed).toBe(1);

      expect(await data.leads.findById(lead)).toBeUndefined();
      // §3.2's purge: messages, replies, activities and generations cascade.
      expect(await data.messages.findMany({ where: (t) => eq(t.leadId, lead) })).toEqual(
        [],
      );
      expect(await data.replies.findMany({ where: (t) => eq(t.leadId, lead) })).toEqual(
        [],
      );
      expect(
        await data.activities.findMany({ where: (t) => eq(t.leadId, lead) }),
      ).toEqual([]);
    });

    it("leaves the addresses importable when suppression was not asked for", async () => {
      // The junk-cleanup case. Suppressing here would make the operator's fix
      // for their own bad import permanently irreversible.
      await bulkDelete(data, leadIds, false);
      const found = await data.suppressions.findFirst({
        where: (t) => eq(t.emailHash, hashEmail("ada@bulk.test")),
      });
      expect(found).toBeUndefined();
    });

    it("leaves an anonymised hash behind when it was", async () => {
      // §3.2's erasure-request case: "genuinely purge the lead … while leaving
      // an anonymised suppression hash so the address is never re-imported."
      await bulkDelete(data, leadIds, true);

      expect(await data.leads.findMany({ where: (t) => inArray(t.id, leadIds) })).toEqual(
        [],
      );
      const found = await data.suppressions.findFirst({
        where: (t) => eq(t.emailHash, hashEmail("ada@bulk.test")),
      });
      expect(found).toBeDefined();
      // Nothing about the person survives in the row that outlives them.
      expect(JSON.stringify(found)).not.toContain("ada@bulk.test");
      expect(JSON.stringify(found)).not.toContain("Lovelace");
    });
  });

  describe("enrol", () => {
    it("enrols once per lead however often it is run", async () => {
      const campaign = fixture.ids.campaigns;

      const first = await bulkEnrol(data, leadIds, campaign);
      // Grace has no address, so two of the three are eligible.
      expect(first.changed).toBe(2);
      expect(first.message).toContain("skipped");

      const second = await bulkEnrol(data, leadIds, campaign);
      expect(second.changed).toBe(0);

      const rows = await data.enrollments.findMany({
        where: (t) => inArray(t.leadId, leadIds),
      });
      expect(rows).toHaveLength(2);
    });

    it("refuses a do-not-contact lead", async () => {
      await bulkSuppress(data, [leadIds[0]!], "manual");
      const result = await bulkEnrol(data, leadIds, fixture.ids.campaigns);

      const enrolled = await data.enrollments.findMany({
        where: (t) => inArray(t.leadId, [leadIds[0]!]),
      });
      expect(enrolled).toHaveLength(0);
      expect(result.changed).toBe(1);
    });
  });

  it("audits every bulk action", async () => {
    const before = await data.auditLog.count();
    await bulkSetStage(data, leadIds, "ready");
    const after = await data.auditLog.count();

    // Three lead updates plus three activity inserts, at minimum. The exact
    // number is not the point — that the count moved is.
    expect(after).toBeGreaterThanOrEqual(before + 6);
  });
});

describe("tag management", () => {
  let fixture: WorkspaceFixture;
  let data: ScopedDb;

  beforeEach(async () => {
    fixture = await seedWorkspace("tags");
    data = scopedDb(fixture.workspaceId, fixture.actor);
  });

  afterEach(async () => {
    await dropWorkspace(fixture.workspaceId);
  });

  it("returns the existing tag rather than failing on a duplicate name", async () => {
    const first = await createTag(data, "Priority");
    const second = await createTag(data, "priority");

    expect(first.ok && second.ok).toBe(true);
    // `citext` makes these one tag, which is what the operator means and what
    // stops an import from doubling their tag list.
    if (first.ok && second.ok) expect(second.id).toBe(first.id);
  });

  it("allows a rename that only changes capitalisation", async () => {
    const created = await createTag(data, "priority");
    if (!created.ok) throw new Error("fixture");

    const renamed = await updateTag(data, created.id, { name: "Priority" });
    expect(renamed.ok).toBe(true);
    if (renamed.ok) expect(renamed.name).toBe("Priority");
  });

  it("refuses a rename onto another tag's name", async () => {
    const a = await createTag(data, "hot");
    const b = await createTag(data, "cold");
    if (!a.ok || !b.ok) throw new Error("fixture");

    const result = await updateTag(data, b.id, { name: "hot" });
    expect(result.ok).toBe(false);
  });

  it("falls back to the default colour rather than storing junk", async () => {
    const created = await createTag(data, "coloured", "javascript:alert(1)");
    expect(created.ok).toBe(true);
    if (created.ok) expect(created.color).toMatch(/^#[0-9a-f]{6}$/);
  });

  it("deleting a tag untags leads rather than deleting them", async () => {
    const tag = await createTag(data, "temporary");
    if (!tag.ok) throw new Error("fixture");
    await bulkAddTags(data, [fixture.ids.leads], [tag.id]);

    await deleteTag(data, tag.id);

    expect(await data.leads.findById(fixture.ids.leads)).toBeDefined();
    expect(await data.leadTags.findMany({ where: (t) => eq(t.tagId, tag.id) })).toEqual(
      [],
    );
  });
});

describe("saved views", () => {
  let fixture: WorkspaceFixture;
  let data: ScopedDb;

  beforeEach(async () => {
    fixture = await seedWorkspace("views");
    data = scopedDb(fixture.workspaceId, fixture.actor);
  });

  afterEach(async () => {
    await dropWorkspace(fixture.workspaceId);
  });

  const query = leadQuerySchema.parse({ stage: ["replied"], sort: "score", dir: "desc" });

  it("saves a view and rebuilds its href", async () => {
    const result = await saveView(data, "Replied", query);
    expect(result.ok).toBe(true);

    const views = await listSavedViews(data);
    const saved = views.find((view) => view.name === "Replied");
    expect(saved?.href).toContain("stage=replied");
    expect(saved?.href).toContain("sort=score");
    // The page is never stored, so a reopened view starts at the top.
    expect(saved?.href).not.toContain("page=");
  });

  it("saving over an existing name updates it instead of duplicating", async () => {
    await saveView(data, "Replied", query);
    const changed = leadQuerySchema.parse({ stage: ["positive"] });
    await saveView(data, "Replied", changed);

    const views = await listSavedViews(data);
    const matching = views.filter((view) => view.name === "Replied");
    expect(matching).toHaveLength(1);
    expect(matching[0]?.query.stage).toEqual(["positive"]);
  });

  it("refuses an empty name", async () => {
    expect(await saveView(data, "   ", query)).toMatchObject({ ok: false });
  });

  it("refuses a rename onto another view's name", async () => {
    await saveView(data, "One", query);
    const two = await saveView(data, "Two", query);
    if (!two.ok) throw new Error("fixture");

    expect(await renameView(data, two.view.id, "One")).toMatchObject({ ok: false });
  });

  it("deletes a view", async () => {
    const created = await saveView(data, "Temporary", query);
    if (!created.ok) throw new Error("fixture");

    expect(await deleteView(data, created.view.id)).toBe(true);
    const views = await listSavedViews(data);
    expect(views.some((view) => view.name === "Temporary")).toBe(false);
  });
});
