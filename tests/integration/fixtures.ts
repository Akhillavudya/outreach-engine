import { randomUUID } from "node:crypto";

import { db } from "@/server/db";
import { scopedDb, type Actor } from "@/server/db/scoped";
import { workspaces } from "@/server/db/schema";
import type { TenantTableName } from "@/server/db/tenancy";

/**
 * Builds a complete tenant graph — one row in every tenant table — so tests
 * can assert against the whole data surface rather than a convenient corner
 * of it.
 *
 * Every row is written through `scopedDb`, which means the fixture also
 * exercises the write path and leaves genuine `auditLog` rows behind. Only
 * `workspaces` is inserted directly, because the workspace *is* the tenant and
 * cannot be created by a handle that is already scoped to one.
 */

/** One representative row id per tenant table. */
export type FixtureIds = Record<TenantTableName, string>;

export interface WorkspaceFixture {
  workspaceId: string;
  slug: string;
  userId: string;
  actor: Actor;
  ids: FixtureIds;
}

/**
 * Creates a workspace and one row in each tenant table.
 *
 * @param label Short discriminator woven into slugs, emails and external ids
 *   so two fixtures in the same test never collide on a unique index.
 */
export async function seedWorkspace(label: string): Promise<WorkspaceFixture> {
  const suffix = randomUUID().slice(0, 8);
  const slug = `${label}-${suffix}`;

  const [workspace] = await db
    .insert(workspaces)
    .values({ name: `${label} workspace`, slug, timezone: "UTC" })
    .returning();
  if (!workspace) throw new Error("fixture: workspace insert returned no row");

  const workspaceId = workspace.id;

  // Bootstrap the owner with the system actor, then act as that user for the
  // rest of the graph — which is how a real workspace comes into being.
  const bootstrap = scopedDb(workspaceId);
  const user = await bootstrap.users.insert({
    email: `owner-${suffix}@${label}.test`,
    name: `${label} owner`,
    role: "owner",
  });

  const actor: Actor = { userId: user.id, ip: "127.0.0.1" };
  const data = scopedDb(workspaceId, actor);

  const mailbox = await data.mailboxes.insert({
    userId: user.id,
    email: `send-${suffix}@${label}.test`,
    provider: "gmail",
  });

  const company = await data.companies.insert({
    name: `${label} co`,
    domain: `${slug}.test`,
  });

  const lead = await data.leads.insert({
    companyId: company.id,
    firstName: "Test",
    lastName: "Lead",
    email: `lead-${suffix}@${label}.test`,
    source: "manual",
    consentBasis: "legitimate_interest",
  });

  const tag = await data.tags.insert({ name: `tag-${suffix}` });

  const leadTag = await data.leadTags.insert({ leadId: lead.id, tagId: tag.id });

  const importRow = await data.imports.insert({ filename: `${label}.csv` });

  const savedView = await data.savedViews.insert({
    name: `view-${suffix}`,
    query: { stage: ["new"], sort: "created", dir: "desc" },
  });

  // The Instagram channel's own table. Unrelated to `leads` by design, so it
  // takes no ids from the rows above.
  const instagramProspect = await data.instagramProspects.insert({
    handle: `ig_${suffix}`,
    sourceQuery: `google "${label} instagram page" (gl=us, page 1)`,
  });

  const instagramScrapeBatch = await data.instagramScrapeBatches.insert({
    city: "California",
    categoryIds: ["cleaning"],
    localities: ["Venice"],
    engine: "ddg",
    style: "natural",
    region: "us",
    pages: 2,
    totalRuns: 1,
  });

  const instagramScrapeRun = await data.instagramScrapeRuns.insert({
    category: `${label} services`,
    place: "California",
    engine: "ddg",
    style: "natural",
    region: "us",
    pages: 3,
  });

  const campaign = await data.campaigns.insert({
    name: `${label} campaign`,
    mailboxId: mailbox.id,
  });

  const aiPrompt = await data.aiPrompts.insert({
    name: `first-touch-${suffix}`,
    systemPrompt: "system",
    userTemplate: "template",
  });

  const step = await data.sequenceSteps.insert({
    campaignId: campaign.id,
    stepIndex: 0,
    channel: "email",
    aiPromptId: aiPrompt.id,
  });

  const enrollment = await data.enrollments.insert({
    campaignId: campaign.id,
    leadId: lead.id,
  });

  const thread = await data.threads.insert({
    providerThreadId: `thread-${suffix}`,
    leadId: lead.id,
  });

  const aiGeneration = await data.aiGenerations.insert({
    leadId: lead.id,
    promptId: aiPrompt.id,
    model: "test-model",
  });

  const message = await data.messages.insert({
    leadId: lead.id,
    enrollmentId: enrollment.id,
    stepId: step.id,
    aiGenerationId: aiGeneration.id,
    subject: "hello",
    idempotencyKey: `${enrollment.id}:0`,
  });

  const emailEvent = await data.emailEvents.insert({
    messageId: message.id,
    type: "delivered",
  });

  const reply = await data.replies.insert({
    messageId: message.id,
    leadId: lead.id,
    threadId: thread.id,
    fromEmail: `lead-${suffix}@${label}.test`,
    receivedAt: new Date(),
  });

  const counter = await data.dailySendCounters.insert({
    mailboxId: mailbox.id,
    date: "2026-08-02",
  });

  const suppression = await data.suppressions.insert({
    emailHash: `hash-${suffix}`,
    domain: `${slug}.test`,
    reason: "manual",
  });

  const meeting = await data.meetings.insert({
    leadId: lead.id,
    provider: "cal_com",
    externalId: `booking-${suffix}`,
    startAt: new Date("2026-08-03T10:00:00Z"),
    endAt: new Date("2026-08-03T10:30:00Z"),
  });

  const task = await data.tasks.insert({
    leadId: lead.id,
    userId: user.id,
    type: "review_draft",
    title: "Review the draft",
  });

  const activity = await data.activities.insert({
    leadId: lead.id,
    actor: "system",
    type: "lead_created",
    summary: "Lead created by fixture",
  });

  // `auditLog` is read-only through the scope, so there is no insert to make —
  // the writes above have already produced rows. Take the newest as this
  // workspace's representative id.
  const auditRows = await data.auditLog.findMany({ limit: 1 });
  const auditRow = auditRows[0];
  if (!auditRow) throw new Error("fixture: expected mutations to write an audit row");

  const ids: FixtureIds = {
    activities: activity.id,
    aiGenerations: aiGeneration.id,
    aiPrompts: aiPrompt.id,
    auditLog: auditRow.id,
    campaigns: campaign.id,
    companies: company.id,
    dailySendCounters: counter.id,
    emailEvents: emailEvent.id,
    enrollments: enrollment.id,
    imports: importRow.id,
    instagramProspects: instagramProspect.id,
    instagramScrapeBatches: instagramScrapeBatch.id,
    instagramScrapeRuns: instagramScrapeRun.id,
    leadTags: leadTag.id,
    leads: lead.id,
    mailboxes: mailbox.id,
    meetings: meeting.id,
    messages: message.id,
    replies: reply.id,
    savedViews: savedView.id,
    sequenceSteps: step.id,
    suppressions: suppression.id,
    tags: tag.id,
    tasks: task.id,
    threads: thread.id,
    users: user.id,
  };

  return { workspaceId, slug, userId: user.id, actor, ids };
}

/**
 * Removes a fixture workspace.
 *
 * Every tenant table cascades from `workspaces`, so one delete is enough —
 * which is itself worth asserting, since §3.2's purge requirement depends on
 * exactly that.
 */
export async function dropWorkspace(workspaceId: string): Promise<void> {
  const { eq } = await import("drizzle-orm");
  await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
}
