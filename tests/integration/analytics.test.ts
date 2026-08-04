import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  EMPTY_WINDOW,
  resolveRange,
  type AnalyticsWindow,
} from "@/server/analytics/window";
import { funnel, headlineMetrics } from "@/server/db/queries/analytics";
import {
  campaignBreakdown,
  stepBreakdown,
  weeklyCohorts,
} from "@/server/db/queries/attribution";
import { searchLeads } from "@/server/db/queries/leads";
import { refreshMessageFacts } from "@/server/db/queries/rollup";
import { scopedDb } from "@/server/db/scoped";
import { leadQuerySchema, type LeadQuery } from "@/server/leads/filters";

import { dropWorkspace, seedWorkspace, type WorkspaceFixture } from "./fixtures";

/**
 * Phase 9's Definition of Done, against a real database — `PLAN.md` §8:
 * "Every displayed number is reproducible by a documented SQL query in
 * `docs/metrics.md`."
 *
 * The claim underneath that, and the one this file exists to prove, is §10's:
 * the system must tell the operator "exactly which sequence step produced this
 * week's meetings". Attribution is a property of the materialised view's SQL,
 * not of any TypeScript, so it can only be proven here — against real messages,
 * real replies and a real refresh.
 *
 * Four things are asserted, in order of how badly getting them wrong would
 * mislead someone:
 *
 *  1. A reply is credited to the step that earned it, and to no other.
 *  2. An out-of-office is credited to nothing at all (§5).
 *  3. Every drilled lead list is exactly the size of the number above it (§8).
 *  4. One workspace's sends never appear in another's numbers (§0 rule 9).
 */

let alpha: WorkspaceFixture;
let beta: WorkspaceFixture;

/** Monday. Every send below is placed relative to this. */
const MONDAY = new Date("2026-06-01T09:00:00.000Z");
const day = (offset: number): Date =>
  new Date(MONDAY.getTime() + offset * 24 * 60 * 60 * 1_000);

const SEND_WINDOW: AnalyticsWindow = {
  ...EMPTY_WINDOW,
  range: "custom",
  from: "2026-06-01",
  to: "2026-06-07",
};

interface Scenario {
  campaignId: string;
  stepIds: string[];
  /** Answered at step 3, after three sends. */
  replier: string;
  /** Auto-responded at step 2. Must count for nothing. */
  outOfOffice: string;
  /** One send, opened, no answer. */
  opener: string;
  /** One send, bounced. */
  bouncer: string;
}

/**
 * Builds a four-step campaign and four leads with different outcomes.
 *
 * Written out rather than looped, because the point of the fixture is that each
 * lead's story is different and the assertions below name them.
 */
async function buildScenario(
  workspace: WorkspaceFixture,
  label: string,
): Promise<Scenario> {
  const scoped = scopedDb(workspace.workspaceId, workspace.actor);

  const campaign = await scoped.campaigns.insert({ name: `${label} sequence` });

  const stepIds: string[] = [];
  for (let index = 0; index < 4; index += 1) {
    const step = await scoped.sequenceSteps.insert({
      campaignId: campaign.id,
      stepIndex: index,
      channel: "email",
      subjectTemplate: `step ${index}`,
    });
    stepIds.push(step.id);
  }

  /** Every lead is enrolled on creation — the campaign is the only path here. */
  const enrollmentOf = new Map<string, string>();

  async function makeLead(name: string): Promise<string> {
    const lead = await scoped.leads.insert({
      firstName: name,
      email: `${name}-${label}@example.test`,
      source: "manual",
      consentBasis: "legitimate_interest",
    });
    const enrollment = await scoped.enrollments.insert({
      campaignId: campaign.id,
      leadId: lead.id,
    });
    enrollmentOf.set(lead.id, enrollment.id);
    return lead.id;
  }

  async function send(
    leadId: string,
    stepIndex: number,
    sentAt: Date,
    threadId: string,
  ): Promise<string> {
    const enrollmentId = enrollmentOf.get(leadId);
    if (!enrollmentId) throw new Error("fixture: lead was not enrolled");

    const message = await scoped.messages.insert({
      leadId,
      enrollmentId,
      stepId: stepIds[stepIndex],
      direction: "outbound",
      status: "sent",
      subject: `step ${stepIndex}`,
      sentAt,
      providerThreadId: threadId,
      idempotencyKey: `${enrollmentId}:${stepIndex}`,
    });
    return message.id;
  }

  const replier = await makeLead("replier");
  const outOfOffice = await makeLead("ooo");
  const opener = await makeLead("opener");
  const bouncer = await makeLead("bouncer");

  // The replier: three sends, then an answer on Thursday. Only step 3 (index 2)
  // may be credited — it is the last message they saw before answering.
  await send(replier, 0, day(0), `t-replier-${label}`);
  await send(replier, 1, day(1), `t-replier-${label}`);
  await send(replier, 2, day(2), `t-replier-${label}`);
  await scoped.replies.insert({
    leadId: replier,
    fromEmail: `replier-${label}@example.test`,
    receivedAt: day(3),
    intent: "positive",
    providerMessageId: `pm-replier-${label}`,
  });

  // The autoresponder: §5 says out-of-office is not a reply. It must not raise
  // any step's reply count, and must not enter the funnel.
  await send(outOfOffice, 0, day(0), `t-ooo-${label}`);
  await send(outOfOffice, 1, day(1), `t-ooo-${label}`);
  await scoped.replies.insert({
    leadId: outOfOffice,
    fromEmail: `ooo-${label}@example.test`,
    receivedAt: day(2),
    intent: "out_of_office",
    providerMessageId: `pm-ooo-${label}`,
  });

  const openerMessage = await send(opener, 0, day(0), `t-opener-${label}`);
  await scoped.emailEvents.insert({
    messageId: openerMessage,
    type: "open",
    occurredAt: day(0),
  });

  const bouncerMessage = await send(bouncer, 0, day(0), `t-bouncer-${label}`);
  await scoped.emailEvents.insert({
    messageId: bouncerMessage,
    type: "bounce",
    occurredAt: day(0),
  });

  return { campaignId: campaign.id, stepIds, replier, outOfOffice, opener, bouncer };
}

let scenario: Scenario;
let other: Scenario;

beforeAll(async () => {
  alpha = await seedWorkspace("analytics-a");
  beta = await seedWorkspace("analytics-b");

  scenario = await buildScenario(alpha, "a");
  other = await buildScenario(beta, "b");

  // The view is the subject of every assertion below, so it is built once here
  // rather than per test — nothing in these tests writes after this point.
  await refreshMessageFacts();
});

afterAll(async () => {
  await dropWorkspace(alpha.workspaceId);
  await dropWorkspace(beta.workspaceId);
});

function windowFor(overrides: Partial<AnalyticsWindow> = {}): AnalyticsWindow {
  return { ...SEND_WINDOW, campaign: scenario.campaignId, ...overrides };
}

describe("step attribution", () => {
  it("credits a reply to the step that earned it, and to no other", async () => {
    const window = windowFor();
    const steps = await stepBreakdown(
      alpha.workspaceId,
      window,
      resolveRange(window, day(7)),
    );

    const byIndex = new Map(steps.map((row) => [row.stepIndex, row]));

    // Step 1 (index 0) reached all four leads and earned nothing: the replier
    // did not answer it, they answered the third message.
    expect(byIndex.get(0)?.leads).toBe(4);
    expect(byIndex.get(0)?.replied).toBe(0);
    expect(byIndex.get(0)?.positive).toBe(0);

    // Step 2 (index 1) reached two and earned nothing.
    expect(byIndex.get(1)?.leads).toBe(2);
    expect(byIndex.get(1)?.replied).toBe(0);

    // Step 3 (index 2) reached one and earned the answer. This single
    // assertion is §10's sentence: it is the follow-up that worked.
    expect(byIndex.get(2)?.leads).toBe(1);
    expect(byIndex.get(2)?.replied).toBe(1);
    expect(byIndex.get(2)?.positive).toBe(1);

    // Step 4 never sent, so it has no row rather than a row of zeros.
    expect(byIndex.has(3)).toBe(false);
  });

  it("counts an out-of-office as no reply at all", async () => {
    const window = windowFor();
    const steps = await stepBreakdown(
      alpha.workspaceId,
      window,
      resolveRange(window, day(7)),
    );

    // §5: "Auto-replies and out-of-office do not count as replies in
    // analytics." The lead received two messages and answered neither.
    expect(steps.reduce((total, row) => total + row.replied, 0)).toBe(1);

    const stages = await funnel(alpha.workspaceId, window, resolveRange(window, day(7)));
    expect(stages.find((stage) => stage.key === "replied")?.leads).toBe(1);
  });

  it("attributes the bounce to the message that bounced", async () => {
    const window = windowFor();
    const steps = await stepBreakdown(
      alpha.workspaceId,
      window,
      resolveRange(window, day(7)),
    );
    expect(steps.find((row) => row.stepIndex === 0)?.bounced).toBe(1);
  });
});

describe("the funnel", () => {
  it("counts people, not messages", async () => {
    const window = windowFor();
    const stages = await funnel(alpha.workspaceId, window, resolveRange(window, day(7)));
    const by = new Map(stages.map((stage) => [stage.key, stage.leads]));

    // Seven messages went to four people. A funnel that counted sends would
    // report seven contacted.
    expect(by.get("contacted")).toBe(4);
    expect(by.get("opened")).toBe(1);
    expect(by.get("replied")).toBe(1);
    expect(by.get("positive")).toBe(1);
    expect(by.get("meeting")).toBe(0);
  });
});

describe("the two anchors", () => {
  it("dates a positive reply by when it arrived, not when the message went out", async () => {
    // The answer landed on the Thursday. A range covering only Monday to
    // Wednesday contains all three sends and none of the answer.
    const beforeReply = windowFor({ from: "2026-06-01", to: "2026-06-03" });
    const covering = windowFor({ from: "2026-06-04", to: "2026-06-05" });

    const missed = await headlineMetrics(
      alpha.workspaceId,
      beforeReply,
      resolveRange(beforeReply, day(7)),
    );
    const caught = await headlineMetrics(
      alpha.workspaceId,
      covering,
      resolveRange(covering, day(7)),
    );

    expect(missed.positiveReplies).toBe(0);
    // ...while the sends themselves are counted in the range they happened in.
    expect(missed.sends).toBe(7);

    expect(caught.positiveReplies).toBe(1);
    expect(caught.sends).toBe(0);
  });
});

describe("drill-through", () => {
  /** Runs the grid exactly as `/leads` would for a given drill URL. */
  async function drilled(overrides: Partial<LeadQuery>): Promise<string[]> {
    const query = leadQuerySchema.parse(overrides);
    const page = await searchLeads(alpha.workspaceId, query);
    return page.rows.map((row) => row.id);
  }

  it("returns exactly the leads behind the step's reply count", async () => {
    const ids = await drilled({
      metric: "replied",
      campaign: scenario.campaignId,
      step: 2,
      from: "2026-06-01",
      to: "2026-06-07",
    });

    expect(ids).toEqual([scenario.replier]);
  });

  it("returns the leads behind the step's send count", async () => {
    const ids = await drilled({
      metric: "contacted",
      campaign: scenario.campaignId,
      step: 0,
      from: "2026-06-01",
      to: "2026-06-07",
    });

    expect(ids.sort()).toEqual(
      [scenario.replier, scenario.outOfOffice, scenario.opener, scenario.bouncer].sort(),
    );
  });

  it("never lists the lead whose only answer was an autoresponder", async () => {
    const ids = await drilled({
      metric: "replied",
      campaign: scenario.campaignId,
      from: "2026-06-01",
      to: "2026-06-07",
    });
    expect(ids).not.toContain(scenario.outOfOffice);
  });

  it("honours the reply anchor, which selects a different set", async () => {
    // Send-anchored over the send week finds the replier; reply-anchored over
    // the same week finds them too, but reply-anchored over the send days
    // alone finds nobody, because the answer had not arrived yet.
    const sent = await drilled({
      metric: "positive",
      from: "2026-06-01",
      to: "2026-06-03",
      by: "sent",
    });
    const arrived = await drilled({
      metric: "positive",
      from: "2026-06-01",
      to: "2026-06-03",
      by: "replied",
    });

    expect(sent).toEqual([scenario.replier]);
    expect(arrived).toEqual([]);
  });
});

describe("tenancy", () => {
  it("never shows one workspace's sends in another's breakdown", async () => {
    const window = windowFor({ campaign: null });
    const range = resolveRange(window, day(7));

    const steps = await stepBreakdown(alpha.workspaceId, window, range);
    const campaigns = await campaignBreakdown(alpha.workspaceId, window, range);
    const cohorts = await weeklyCohorts(alpha.workspaceId, window, range, day(7));

    // Both workspaces have an identical four-step campaign. If the scope
    // leaked, every count here would double.
    expect(steps.reduce((total, row) => total + row.sends, 0)).toBe(7);
    expect(campaigns.some((row) => row.campaignId === other.campaignId)).toBe(false);
    expect(cohorts.reduce((total, row) => total + row.sends, 0)).toBe(7);
  });

  it("refuses a drill into another workspace's campaign", async () => {
    const query = leadQuerySchema.parse({
      metric: "contacted",
      campaign: other.campaignId,
    });
    const page = await searchLeads(alpha.workspaceId, query);

    // The campaign id is real, and belongs to someone else. The right answer
    // is an empty list, not that workspace's leads.
    expect(page.rows).toEqual([]);
  });
});

describe("weekly cohorts", () => {
  it("keeps a lead in the week it was first contacted", async () => {
    const window = windowFor();
    const cohorts = await weeklyCohorts(
      alpha.workspaceId,
      window,
      resolveRange(window, day(7)),
      day(7),
    );

    const week = cohorts.find((row) => row.cohortWeek === "2026-06-01");
    expect(week).toBeDefined();
    // All four were first contacted on the Monday, so they are one cohort —
    // including the replier, whose answer to a Wednesday send still belongs to
    // the week their conversation started.
    expect(week?.cohortSize).toBe(4);
    expect(week?.replied).toBe(1);
    expect(week?.positive).toBe(1);
  });
});

describe("the rollup", () => {
  it("produces the same numbers when it runs twice", async () => {
    const window = windowFor();
    const range = resolveRange(window, day(7));
    const before = await stepBreakdown(alpha.workspaceId, window, range);

    // §0 rule 7: assume every job runs twice. A derived view has nothing to
    // duplicate, and this is the assertion that says so.
    await refreshMessageFacts();

    const after = await stepBreakdown(alpha.workspaceId, window, range);
    expect(after).toEqual(before);
  });

  it("reports how much it measured", async () => {
    const result = await refreshMessageFacts();
    expect(result.concurrent).toBe(true);
    // Seven sends in each of the two workspaces, plus whatever the base
    // fixtures left behind. The floor is what matters.
    expect(result.rowCount).toBeGreaterThanOrEqual(14);
  });
});
