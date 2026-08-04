import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";

import { enrolLead } from "@/server/campaigns/enrol";
import { markManualSent } from "@/server/campaigns/manual";
import { renderMessage } from "@/server/campaigns/render";
import { stopOnReply } from "@/server/campaigns/stop";
import { runEnrollmentTick } from "@/server/campaigns/tick";
import { setSendingPaused, updateWorkspaceSettings } from "@/server/db/queries/workspace";
import { scopedDb, type ScopedDb } from "@/server/db/scoped";
import { storeTokens } from "@/server/sending/mailbox";
import { sendMessage } from "@/server/sending/send";

import { dropWorkspace, seedWorkspace, type WorkspaceFixture } from "./fixtures";
import { fakeGmail, type FakeGmail } from "./gmail";

/**
 * Phase 6's Definition of Done, stated as §8 states it:
 *
 * "An integration test runs a 4-step sequence end to end against a mock Gmail
 * client with a simulated clock, and proves a reply at step 2 cancels steps 3
 * and 4."
 *
 * **The clock is a parameter, not a fake timer.** `deps.now` on `sendMessage`,
 * `TickDeps.now`, and the `now` argument to `dueEnrollments` are all real
 * arguments, which is why 24 simulated days pass in milliseconds without
 * `vi.useFakeTimers` — which would in any case hang the `postgres` driver's
 * pool. It is also why nothing in the scheduling path may use SQL `now()`: a
 * single one would make this whole file a fiction.
 */

let fixture: WorkspaceFixture;
let data: ScopedDb;

/** 2026-03-02 is a Monday. */
const T0 = new Date("2026-03-02T09:00:00.000Z");

/** `T0 + d days + h hours`. */
const at = (days: number, hours = 0): Date =>
  new Date(T0.getTime() + days * 86_400_000 + hours * 3_600_000);

/** Always inside the window, every day, so only the schedule is under test. */
const ALWAYS_OPEN = {
  windowStart: 0,
  windowEnd: 1440,
  sendingDays: [1, 2, 3, 4, 5, 6, 7],
  timezone: "UTC",
} as const;

/**
 * Stands in for pg-boss: the tick dispatches, the render job renders, the send
 * job sends — all inline, on the simulated clock.
 *
 * `ignoreSpacing` throughout, because §3.3's jitter reads the counter row's
 * *wall-clock* `updatedAt`, which the simulated clock does not control. The cap
 * and the warm-up ramp are still live; only the pacing deferral is bypassed.
 */
async function tick(now: Date, gmail: FakeGmail, options: { render?: boolean } = {}) {
  return runEnrollmentTick({
    now,
    async onMessageCreated({ workspaceId, messageId }) {
      if (options.render === false) return;
      const scoped = scopedDb(workspaceId);
      await renderMessage(scoped, messageId, {
        now,
        async onReadyToSend() {
          await sendMessage(scoped, messageId, { gmail, now, ignoreSpacing: true });
        },
      });
    },
    async onMessageRevived({ workspaceId, messageId }) {
      const scoped = scopedDb(workspaceId);
      await sendMessage(scoped, messageId, { gmail, now, ignoreSpacing: true });
    },
  });
}

/**
 * A workspace where a send would actually succeed: postal address (§3.2 blocks
 * sending without one), a healthy mailbox with tokens, an always-open window,
 * and — critically — **no warm-up ramp**, which would otherwise cap the day at
 * ten and is irrelevant to what this file tests.
 */
async function prepare(): Promise<void> {
  await updateWorkspaceSettings(fixture.workspaceId, {
    postalAddress: "Acme Ltd, 12 Example Street, London EC1A 1AA",
    timezone: "UTC",
  });
  await setSendingPaused(fixture.workspaceId, false);

  await data.mailboxes.update(fixture.ids.mailboxes, {
    ...ALWAYS_OPEN,
    sendingDays: [...ALWAYS_OPEN.sendingDays],
    dailyCap: 50,
    warmupStartedAt: null,
    status: "healthy",
  });

  await storeTokens(data, fixture.ids.mailboxes, {
    accessToken: "test-access-token",
    refreshToken: "test-refresh-token",
    expiresAt: new Date(T0.getTime() + 365 * 86_400_000),
    scope: "https://www.googleapis.com/auth/gmail.send",
  });
}

interface CampaignOptions {
  status?: "draft" | "active" | "paused" | "archived";
  stopOnReply?: boolean;
  requireApproval?: boolean;
  windowStart?: number;
  windowEnd?: number;
  delays?: readonly number[];
  channels?: readonly ("email" | "linkedin_manual" | "whatsapp_manual")[];
}

/** A campaign with template steps — no LLM anywhere in this file. */
async function seedCampaign(label: string, options: CampaignOptions = {}) {
  const delays = options.delays ?? [0, 3, 7, 14];

  const campaign = await data.campaigns.insert({
    name: `${label} campaign`,
    status: options.status ?? "active",
    mailboxId: fixture.ids.mailboxes,
    stopOnReply: options.stopOnReply ?? true,
    // Off, so the sequence runs unattended — which is the thing under test.
    requireApproval: options.requireApproval ?? false,
    ...(options.windowStart !== undefined ? { windowStart: options.windowStart } : {}),
    ...(options.windowEnd !== undefined ? { windowEnd: options.windowEnd } : {}),
  });

  for (const [index, delayDays] of delays.entries()) {
    await data.sequenceSteps.insert({
      campaignId: campaign.id,
      stepIndex: index,
      channel: options.channels?.[index] ?? "email",
      delayDays,
      delayHours: 0,
      subjectTemplate: `Step ${index + 1} for {{company|your team}}`,
      bodyTemplate: `Hi {{firstName}},\n\nStep ${index + 1} about your checkout.\n\nAkhil`,
    });
  }

  return campaign;
}

let leadCounter = 0;

async function seedLead(name = "Priya") {
  leadCounter += 1;
  return data.leads.insert({
    // The fixture's company, so `{{company}}` has something real to resolve to
    // rather than quietly proving only that the fallback works.
    companyId: fixture.ids.companies,
    firstName: name,
    lastName: `Nair${leadCounter}`,
    // `timezone: null` on purpose — the window then resolves to the mailbox's,
    // leaving exactly one variable under test.
    timezone: null,
    email: `seq-${leadCounter}-${fixture.slug}@example.test`,
    source: "manual",
    consentBasis: "legitimate_interest",
    stage: "ready",
  });
}

/** The message a given step produced, by its idempotency key. */
async function stepMessage(enrollmentId: string, stepIndex: number) {
  return data.messages.findFirst({
    where: (t) => eq(t.idempotencyKey, `${enrollmentId}:${stepIndex}`),
  });
}

beforeAll(async () => {
  fixture = await seedWorkspace("seq");
  data = scopedDb(fixture.workspaceId, fixture.actor);
  await prepare();
});

afterAll(async () => {
  await dropWorkspace(fixture.workspaceId);
});

afterEach(async () => {
  // `enrollment.tick` serves every workspace, so an enrollment left running by
  // one test would be advanced by the next test's tick and land in its Gmail
  // count. Neutralised rather than deleted, so failures stay inspectable.
  const live = await data.enrollments.findMany({
    where: (t) => inArray(t.status, ["active", "paused"]),
  });
  for (const enrollment of live) {
    await data.enrollments.update(enrollment.id, {
      status: "completed",
      nextRunAt: null,
    });
  }
});

describe("a four-step sequence on a simulated clock", () => {
  it("sends step 1, waits three days for step 2, and stops on the reply", async () => {
    const gmail = fakeGmail();
    const campaign = await seedCampaign("dod");
    const lead = await seedLead();

    /* ---------------- T0: enrol ---------------- */

    const enrolled = await enrolLead(
      data,
      { leadId: lead.id, campaignId: campaign.id },
      { now: T0 },
    );
    expect(enrolled.kind).toBe("enrolled");
    if (enrolled.kind !== "enrolled") return;

    const id = enrolled.enrollmentId;
    let enrollment = await data.enrollments.findById(id);
    expect(enrollment?.status).toBe("active");
    expect(enrollment?.currentStep).toBe(0);
    expect(enrollment?.nextRunAt).toEqual(T0);

    /* ---------------- T0: the first touch ---------------- */

    await tick(T0, gmail);

    const first = await stepMessage(id, 0);
    expect(first?.status).toBe("sent");
    expect(first?.sentAt).toEqual(T0);
    expect(gmail.sent).toHaveLength(1);
    // The merge fields ran: a mail-merge that silently produced "Hi ," would
    // otherwise pass every other assertion in this test.
    expect(first?.bodyText).toContain("Priya");
    expect(first?.subject).toContain("seq co");

    enrollment = await data.enrollments.findById(id);
    expect(enrollment?.currentStep).toBe(1);

    /* ---------------- T0 again: idempotency ---------------- */

    await tick(T0, gmail);
    const messagesAtT0 = await data.messages.findMany({
      where: (t) => eq(t.enrollmentId, id),
    });
    // The unique index on `idempotencyKey` is what makes this true — not a
    // check-then-write in the handler (§0 rule 7).
    expect(messagesAtT0).toHaveLength(1);
    expect(gmail.sent).toHaveLength(1);

    /* ---------------- T0+1d: not due, and anchored on the send ---------------- */

    await tick(at(1), gmail);

    expect(await stepMessage(id, 1)).toBeUndefined();
    enrollment = await data.enrollments.findById(id);
    // D27 under test: step 2's delay of three days runs from step 1's `sentAt`,
    // not from enrolment and not from "now".
    expect(enrollment?.nextRunAt).toEqual(at(3));

    /* ---------------- T0+3d: the follow-up ---------------- */

    await tick(at(3), gmail);

    const second = await stepMessage(id, 1);
    expect(second?.status).toBe("sent");
    expect(gmail.sent).toHaveLength(2);

    enrollment = await data.enrollments.findById(id);
    expect(enrollment?.currentStep).toBe(2);

    // One more tick, once the send has landed, resolves the next due date.
    await tick(at(3, 1), gmail);
    enrollment = await data.enrollments.findById(id);
    // Step 3's seven days, measured from step 2's send: day 10, not day 7.
    expect(enrollment?.nextRunAt).toEqual(at(10));

    /* ---------------- T0+3d+2h: the prospect replies ---------------- */

    const replyAt = at(3, 2);
    await data.replies.insert({
      messageId: second?.id ?? null,
      leadId: lead.id,
      fromEmail: lead.email ?? "",
      snippet: "Interesting — can we talk Thursday?",
      receivedAt: replyAt,
    });

    // Exactly the seam Phase 7's `reply.classify` will call.
    const stopped = await stopOnReply(data, lead.id, {
      ...(second?.id ? { messageId: second.id } : {}),
      now: replyAt,
    });

    expect(stopped.enrollmentsStopped).toBe(1);

    enrollment = await data.enrollments.findById(id);
    expect(enrollment?.status).toBe("stopped_replied");
    expect(enrollment?.nextRunAt).toBeNull();
    expect(enrollment?.completedAt).toEqual(replyAt);

    const replied = await data.leads.findById(lead.id);
    expect(replied?.stage).toBe("replied");

    const activities = await data.activities.findMany({
      where: (t) => eq(t.leadId, lead.id),
    });
    expect(activities.map((a) => a.type)).toContain("reply_stopped_sequence");

    /* ---------------- T0+10d and T0+24d: nothing more goes out ---------------- */

    await tick(at(10), gmail);
    expect(await stepMessage(id, 2)).toBeUndefined();

    await tick(at(24), gmail);
    expect(await stepMessage(id, 3)).toBeUndefined();

    // The DoD, stated as the DoD states it: a reply at step 2 cancelled steps
    // 3 and 4.
    expect(gmail.sent).toHaveLength(2);
  });
});

describe("stop-on-reply", () => {
  it("crosses campaigns, and honours each campaign's own flag", async () => {
    const gmail = fakeGmail();
    const lead = await seedLead("Arun");

    const a = await seedCampaign("cross-a");
    const b = await seedCampaign("cross-b");
    // §4's per-campaign flag. Read from *this* enrolment's campaign, not from
    // wherever the reply arrived.
    const c = await seedCampaign("cross-c", { stopOnReply: false });

    const ids: string[] = [];
    for (const campaign of [a, b, c]) {
      const outcome = await enrolLead(
        data,
        { leadId: lead.id, campaignId: campaign.id },
        { now: T0 },
      );
      if (outcome.kind === "enrolled") ids.push(outcome.enrollmentId);
    }
    expect(ids).toHaveLength(3);

    await tick(T0, gmail);

    const result = await stopOnReply(data, lead.id, { now: at(0, 1) });

    // §3.3: "cancels every pending step for that lead across all campaigns, not
    // just the current one". The absence of a campaign filter is the feature.
    expect(result.enrollmentsStopped).toBe(2);
    expect(result.campaignsAffected).toBe(2);
    expect(result.enrollmentsKept).toBe(1);

    const statuses = await Promise.all(
      ids.map(async (id) => (await data.enrollments.findById(id))?.status),
    );
    expect(statuses).toEqual(["stopped_replied", "stopped_replied", "active"]);
  });

  it("cancels a pending step that was already rendered", async () => {
    const gmail = fakeGmail();
    const campaign = await seedCampaign("pending");
    const lead = await seedLead("Meera");

    const outcome = await enrolLead(
      data,
      { leadId: lead.id, campaignId: campaign.id },
      { now: T0 },
    );
    if (outcome.kind !== "enrolled") throw new Error("expected an enrolment");

    // Dispatched but never sent: the row sits in `scheduled` with a body, which
    // is precisely the case stopping the enrolment alone would miss — its own
    // send job would still deliver it tomorrow.
    await tick(T0, gmail, { render: false });
    const pending = await stepMessage(outcome.enrollmentId, 0);
    expect(pending?.status).toBe("scheduled");

    const result = await stopOnReply(data, lead.id, { now: at(0, 1) });
    expect(result.messagesCancelled).toBe(1);

    const cancelled = await stepMessage(outcome.enrollmentId, 0);
    expect(cancelled?.status).toBe("skipped");
    expect(cancelled?.skipReason).toBe("replied");
    expect(gmail.sent).toHaveLength(0);
  });
});

describe("the tick", () => {
  it("parks while the previous step is still unsent", async () => {
    const gmail = fakeGmail();
    const campaign = await seedCampaign("inflight");
    const lead = await seedLead("Nikhil");

    const outcome = await enrolLead(
      data,
      { leadId: lead.id, campaignId: campaign.id },
      { now: T0 },
    );
    if (outcome.kind !== "enrolled") throw new Error("expected an enrolment");

    await tick(T0, gmail, { render: false });

    // Far past step 2's three days: the step is due by the calendar and still
    // must not go, because step 1 never landed. This is what resolves the
    // five-minute tick against §3.3's 45–240 second jitter.
    await tick(at(5), gmail, { render: false });

    expect(await stepMessage(outcome.enrollmentId, 1)).toBeUndefined();

    const enrollment = await data.enrollments.findById(outcome.enrollmentId);
    expect(enrollment?.currentStep).toBe(1);
    expect(enrollment?.nextRunAt).toEqual(new Date(at(5).getTime() + 15 * 60_000));
  });

  it("creates nothing outside the sending window", async () => {
    const gmail = fakeGmail();
    const campaign = await seedCampaign("window", {
      windowStart: 9 * 60,
      windowEnd: 17 * 60,
    });
    const lead = await seedLead("Sana");

    // 22:00 UTC on the Monday — well outside 09:00–17:00.
    const evening = at(0, 13);
    const outcome = await enrolLead(
      data,
      { leadId: lead.id, campaignId: campaign.id },
      { now: evening },
    );
    if (outcome.kind !== "enrolled") throw new Error("expected an enrolment");

    await tick(evening, gmail);

    // The highest-impact trap in this phase: a message created here would be
    // skipped `outside_window` by the send job and never retried, so the
    // sequence would die overnight while looking healthy.
    expect(await stepMessage(outcome.enrollmentId, 0)).toBeUndefined();
    expect(gmail.sent).toHaveLength(0);

    const enrollment = await data.enrollments.findById(outcome.enrollmentId);
    expect(enrollment?.currentStep).toBe(0);
    // Tuesday 09:00 UTC.
    expect(enrollment?.nextRunAt).toEqual(at(1));
  });

  it("revives a step skipped for the daily cap instead of losing it", async () => {
    const gmail = fakeGmail();
    const campaign = await seedCampaign("cap");
    const lead = await seedLead("Ravi");

    await data.mailboxes.update(fixture.ids.mailboxes, { dailyCap: 0 });

    const outcome = await enrolLead(
      data,
      { leadId: lead.id, campaignId: campaign.id },
      { now: T0 },
    );
    if (outcome.kind !== "enrolled") throw new Error("expected an enrolment");

    await tick(T0, gmail);

    const capped = await stepMessage(outcome.enrollmentId, 0);
    expect(capped?.status).toBe("skipped");
    expect(capped?.skipReason).toBe("daily_cap");

    await data.mailboxes.update(fixture.ids.mailboxes, { dailyCap: 50 });

    // The next tick puts the *same row* back rather than advancing to step 2 —
    // the cap resets on the mailbox's calendar day, so the step has not
    // happened yet; it simply has not had its turn.
    await tick(at(0, 1), gmail);

    const revived = await stepMessage(outcome.enrollmentId, 0);
    expect(revived?.id).toBe(capped?.id);
    expect(revived?.status).toBe("sent");
    expect(revived?.skipReason).toBeNull();

    const enrollment = await data.enrollments.findById(outcome.enrollmentId);
    expect(enrollment?.currentStep).toBe(1);
  });
});

describe("manual-assist channels", () => {
  it("never sends, raises a task, and anchors the next step on the manual send", async () => {
    const gmail = fakeGmail();
    const campaign = await seedCampaign("manual", {
      delays: [0, 2],
      channels: ["linkedin_manual", "email"],
    });
    const lead = await seedLead("Devi");
    await data.leads.update(lead.id, {
      linkedinUrl: `https://www.linkedin.com/in/devi-${leadCounter}/`,
    });

    const outcome = await enrolLead(
      data,
      { leadId: lead.id, campaignId: campaign.id },
      { now: T0 },
    );
    if (outcome.kind !== "enrolled") throw new Error("expected an enrolment");

    await tick(T0, gmail);

    const step1 = await stepMessage(outcome.enrollmentId, 0);
    // §3.1, enforced structurally: `render.ts` never calls `onReadyToSend` on a
    // manual channel, so there is no path from here to Gmail.
    expect(step1?.status).toBe("draft");
    expect(step1?.channel).toBe("linkedin_manual");
    expect(gmail.sent).toHaveLength(0);

    const tasks = await data.tasks.findMany({
      where: (t) => eq(t.messageId, step1?.id ?? ""),
    });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.type).toBe("send_linkedin");

    // Rendering twice must not leave the operator two identical rows to clear:
    // the `(messageId, type)` unique index decides, not a check.
    await renderMessage(data, step1?.id ?? "", { now: T0 });
    expect(await data.tasks.count((t) => eq(t.messageId, step1?.id ?? ""))).toBe(1);

    /* ---------------- the operator logs the send ---------------- */

    const loggedAt = at(1);
    const logged = await markManualSent(data, step1?.id ?? "", { now: loggedAt });
    expect(logged.ok).toBe(true);

    const open = await data.tasks.findMany({
      where: (t) => eq(t.messageId, step1?.id ?? ""),
    });
    expect(open[0]?.completedAt).toEqual(loggedAt);

    // And the next step is anchored on *that* `sentAt`, with no special case
    // anywhere in the tick: two days after the manual send, not after enrolment.
    await tick(at(1, 1), gmail);
    const enrollment = await data.enrollments.findById(outcome.enrollmentId);
    expect(enrollment?.nextRunAt).toEqual(at(3));

    await tick(at(3), gmail);
    const step2 = await stepMessage(outcome.enrollmentId, 1);
    expect(step2?.status).toBe("sent");
    expect(gmail.sent).toHaveLength(1);
  });
});
