import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";

import { createVersion } from "@/server/ai/prompts";
import type { LlmProvider, LlmRequest, LlmResponse } from "@/server/clients/llm";
import { scopedDb, type ScopedDb } from "@/server/db/scoped";
import { CLASSIFY_PROMPT, classifyReply } from "@/server/inbox/classify";
import { correctReplyIntent } from "@/server/inbox/correct";
import { syncMailbox } from "@/server/inbox/sync";
import { hashEmail } from "@/server/leads/suppression";
import { storeTokens, type Mailbox } from "@/server/sending/mailbox";

import { dropWorkspace, seedWorkspace, type WorkspaceFixture } from "./fixtures";
import { fakeGmailRead, type FakeGmailRead } from "./gmail-read";

/**
 * Phase 7's Definition of Done, against a real database — §8:
 *
 *  - "Replies appear within 2 minutes."
 *  - "Out-of-office reschedules rather than stopping."
 *  - "A hard bounce suppresses the address and stops every enrolment for it."
 *
 * The first is a claim about latency, which no test can observe: it is made
 * true by the two-minute cron in `src/worker/index.ts` plus the fact that **one**
 * sync pass is sufficient to turn a Gmail history entry into a stored,
 * classified reply. The second half is what is proven here.
 *
 * The clock is a parameter throughout (`SyncDeps.now`, `ClassifyOptions.now`),
 * as in `campaigns.test.ts`, so a rescheduled sequence can be asserted against
 * a known instant rather than against wall-clock arithmetic.
 */

let fixture: WorkspaceFixture;
let data: ScopedDb;
let mailbox: Mailbox;

const NOW = new Date("2026-08-04T09:00:00.000Z");

const GMAIL_SCOPES =
  "openid email https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.readonly";

/** A DSN body for a permanent failure at `address`. */
const hardDsn = (address: string): string =>
  [
    "Reporting-MTA: dns; googlemail.com",
    "",
    `Final-Recipient: rfc822; ${address}`,
    "Action: failed",
    "Status: 5.1.1",
    "Diagnostic-Code: smtp; 550-5.1.1 The email account that you tried to reach does not exist.",
  ].join("\n");

const softDsn = (address: string): string =>
  [
    `Final-Recipient: rfc822; ${address}`,
    "Action: failed",
    "Status: 4.2.2",
    "Diagnostic-Code: smtp; 452 4.2.2 The recipient's mailbox is full.",
  ].join("\n");

/** A provider that returns scripted replies and records what it was asked. */
function scriptedProvider(replies: string[]): LlmProvider & { calls: LlmRequest[] } {
  const calls: LlmRequest[] = [];
  let index = 0;

  return {
    id: "gemini",
    model: "claude-sonnet-5",
    calls,
    async complete(request: LlmRequest): Promise<LlmResponse> {
      calls.push(request);
      const text = replies[index] ?? replies.at(-1) ?? "";
      index += 1;
      return {
        text,
        inputTokens: 400,
        outputTokens: 40,
        model: "claude-sonnet-5",
        latencyMs: 30,
      };
    },
  };
}

const classification = (
  intent: string,
  confidence = 0.95,
  reasoning = "they asked to see it",
): string => JSON.stringify({ intent, confidence, reasoning });

let counter = 0;

/**
 * A lead with a live campaign, an active enrolment, and a sent message sitting
 * in a Gmail thread — the state every reply in this file arrives into.
 */
async function seedConversation(options: { threadId: string; stopOnReply?: boolean }) {
  counter += 1;
  const email = `prospect-${counter}-${fixture.slug}@example.test`;

  const lead = await data.leads.insert({
    companyId: fixture.ids.companies,
    firstName: "Sam",
    lastName: `Patel${counter}`,
    email,
    source: "manual",
    consentBasis: "legitimate_interest",
    stage: "contacted",
  });

  const campaign = await data.campaigns.insert({
    name: `inbox campaign ${counter}`,
    status: "active",
    mailboxId: fixture.ids.mailboxes,
    stopOnReply: options.stopOnReply ?? true,
  });

  const step = await data.sequenceSteps.insert({
    campaignId: campaign.id,
    stepIndex: 0,
    channel: "email",
    subjectTemplate: "your new site",
    bodyTemplate: "Hi {{firstName}}",
  });

  const enrollment = await data.enrollments.insert({
    campaignId: campaign.id,
    leadId: lead.id,
    status: "active",
    currentStep: 1,
    nextRunAt: new Date(NOW.getTime() + 3_600_000),
  });

  const sent = await data.messages.insert({
    leadId: lead.id,
    enrollmentId: enrollment.id,
    stepId: step.id,
    direction: "outbound",
    status: "sent",
    subject: "your new site",
    bodyText: "Hi Sam",
    sentAt: new Date(NOW.getTime() - 86_400_000),
    providerMessageId: `sent-${counter}`,
    providerThreadId: options.threadId,
    idempotencyKey: `${enrollment.id}:0`,
  });

  // A follow-up already rendered and waiting — the thing §3.3 says a reply must
  // cancel, and the half a plain enrolment stop would miss.
  const pending = await data.messages.insert({
    leadId: lead.id,
    enrollmentId: enrollment.id,
    stepId: step.id,
    direction: "outbound",
    status: "scheduled",
    subject: "following up",
    bodyText: "Just checking",
    scheduledAt: new Date(NOW.getTime() + 86_400_000),
    idempotencyKey: `${enrollment.id}:1`,
  });

  return { lead, campaign, enrollment, sent, pending, email };
}

/** One sync pass with the fake mailbox, classifying inline where the worker would. */
async function sync(
  gmail: FakeGmailRead,
  options: { provider?: LlmProvider; now?: Date; maxMessages?: number } = {},
) {
  const current = await data.mailboxes.findById(fixture.ids.mailboxes);
  if (!current) throw new Error("mailbox vanished");

  const classified: string[] = [];

  const result = await syncMailbox(data, current, {
    gmail,
    now: options.now ?? NOW,
    ...(options.maxMessages === undefined ? {} : { maxMessages: options.maxMessages }),
    async onReplyStored({ replyId }) {
      classified.push(replyId);
      if (!options.provider) return;
      await classifyReply(data, replyId, {
        provider: options.provider,
        now: options.now ?? NOW,
      });
    },
  });

  return { ...result, classified };
}

beforeAll(async () => {
  fixture = await seedWorkspace("inbox");
  data = scopedDb(fixture.workspaceId, fixture.actor);

  await data.mailboxes.update(fixture.ids.mailboxes, {
    email: "operator@agency.test",
    status: "healthy",
    historyId: "1000",
  });

  // A grant that includes `gmail.readonly` — without it `syncMailbox` refuses,
  // which is itself asserted below.
  await storeTokens(data, fixture.ids.mailboxes, {
    accessToken: "test-access-token",
    refreshToken: "test-refresh-token",
    expiresAt: new Date(NOW.getTime() + 365 * 86_400_000),
    scope: GMAIL_SCOPES,
  });

  const refreshed = await data.mailboxes.findById(fixture.ids.mailboxes);
  if (!refreshed) throw new Error("mailbox vanished");
  mailbox = refreshed;

  await createVersion(data, CLASSIFY_PROMPT, {
    systemPrompt: "Classify the reply. Return JSON.",
    userTemplate: "From {{firstName}} at {{company}} re {{subject}}:\n\n{{reply}}",
    variables: [
      { name: "firstName" },
      { name: "company" },
      { name: "subject" },
      { name: "reply" },
    ],
    activate: true,
  });
});

afterAll(async () => {
  await dropWorkspace(fixture.workspaceId);
});

afterEach(async () => {
  // The cursor is per-mailbox and shared across tests in this file; resetting it
  // keeps each case independent of the last one's history position.
  await data.mailboxes.update(fixture.ids.mailboxes, { historyId: "1000" });

  // `enrollment.tick` is not run here, but a live enrolment left behind would
  // still be advanced by another file's tick. Neutralised rather than deleted,
  // so a failure stays inspectable.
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

describe("a reply arriving in one sync pass", () => {
  it("stores it, classifies it, stops every pending step, and moves the lead", async () => {
    const conversation = await seedConversation({ threadId: "thread-positive" });
    const gmail = fakeGmailRead();
    const provider = scriptedProvider([classification("positive", 0.96)]);

    gmail.deliver({
      id: "msg-positive",
      threadId: "thread-positive",
      from: `Sam Patel <${conversation.email}>`,
      subject: "Re: your new site",
      body: "Tuesday works — send it over.\n\nOn Mon, Akhil wrote:\n> pitch",
    });

    const result = await sync(gmail, { provider });

    expect(result.repliesStored).toBe(1);
    expect(result.discarded).toBe(0);

    const reply = await data.replies.findFirst({
      where: (t) => eq(t.providerMessageId, "msg-positive"),
    });
    expect(reply?.leadId).toBe(conversation.lead.id);
    expect(reply?.intent).toBe("positive");
    // The quoted history is stripped before anything stores or reads it.
    expect(reply?.bodyText).toBe("Tuesday works — send it over.");
    expect(reply?.bodyText).not.toContain("pitch");

    // The Phase 6 seam fired: the enrolment stopped and the *rendered* follow-up
    // was cancelled, not just the enrolment.
    const enrollment = await data.enrollments.findById(conversation.enrollment.id);
    expect(enrollment?.status).toBe("stopped_replied");

    const pending = await data.messages.findById(conversation.pending.id);
    expect(pending?.status).toBe("skipped");
    expect(pending?.skipReason).toBe("replied");

    const lead = await data.leads.findById(conversation.lead.id);
    expect(lead?.stage).toBe("positive");

    const tasks = await data.tasks.findMany({
      where: (t) =>
        and(eq(t.leadId, conversation.lead.id), eq(t.type, "reply_follow_up")),
    });
    expect(tasks).toHaveLength(1);

    // Cost is logged, as §6 requires of every generation.
    const generations = await data.aiGenerations.findMany({
      where: (t) => eq(t.leadId, conversation.lead.id),
    });
    expect(generations[0]?.inputTokens).toBe(400);
    expect(Number(generations[0]?.costUsd)).toBeGreaterThanOrEqual(0);
  });

  it("creates the thread row so the next reply is one indexed lookup", async () => {
    const conversation = await seedConversation({ threadId: "thread-row" });
    const gmail = fakeGmailRead();

    gmail.deliver({
      id: "msg-thread-row",
      threadId: "thread-row",
      from: conversation.email,
      subject: "Re: your new site",
      body: "ok",
    });

    await sync(gmail, { provider: scriptedProvider([classification("neutral", 0.8)]) });

    const thread = await data.threads.findFirst({
      where: (t) => eq(t.providerThreadId, "thread-row"),
    });
    expect(thread?.leadId).toBe(conversation.lead.id);
    expect(thread?.subject).toBe("Re: your new site");
  });

  it("is idempotent — the same message processed twice stores one reply", async () => {
    const conversation = await seedConversation({ threadId: "thread-twice" });
    const gmail = fakeGmailRead();
    const provider = scriptedProvider([classification("neutral", 0.9)]);

    const message = {
      id: "msg-twice",
      threadId: "thread-twice",
      from: conversation.email,
      subject: "Re: your new site",
      body: "noted",
    };

    gmail.deliver(message);
    const first = await sync(gmail, { provider });

    // A crash between processing the page and storing the cursor replays it.
    gmail.deliver(message);
    const second = await sync(gmail, { provider });

    expect(first.repliesStored).toBe(1);
    expect(second.repliesStored).toBe(0);
    expect(second.duplicates).toBe(1);

    const replies = await data.replies.findMany({
      where: (t) => eq(t.leadId, conversation.lead.id),
    });
    expect(replies).toHaveLength(1);
    // One model call, not two.
    expect(provider.calls).toHaveLength(1);
  });
});

describe("out-of-office", () => {
  it("reschedules the sequence rather than stopping it, and never calls the model", async () => {
    const conversation = await seedConversation({ threadId: "thread-ooo" });
    const gmail = fakeGmailRead();
    const provider = scriptedProvider([classification("positive")]);

    gmail.deliver({
      id: "msg-ooo",
      threadId: "thread-ooo",
      from: conversation.email,
      subject: "Automatic reply: Out of office",
      headers: [{ name: "Auto-Submitted", value: "auto-replied" }],
      body: "I am away from my desk and will respond on my return.",
    });

    const result = await sync(gmail, { provider });

    expect(result.repliesStored).toBe(1);
    // Decided from the headers — the classifier was never asked.
    expect(provider.calls).toHaveLength(0);
    expect(result.classified).toHaveLength(0);

    const reply = await data.replies.findFirst({
      where: (t) => eq(t.providerMessageId, "msg-ooo"),
    });
    expect(reply?.intent).toBe("out_of_office");
    expect(Number(reply?.confidence)).toBe(1);

    // The Definition of Done: still running, just later.
    const enrollment = await data.enrollments.findById(conversation.enrollment.id);
    expect(enrollment?.status).toBe("active");
    expect(enrollment?.nextRunAt?.getTime()).toBeGreaterThan(
      NOW.getTime() + 2 * 86_400_000,
    );

    // And the follow-up was not cancelled.
    const pending = await data.messages.findById(conversation.pending.id);
    expect(pending?.status).toBe("scheduled");

    // The stage is untouched: an absence notice is not a reply.
    const lead = await data.leads.findById(conversation.lead.id);
    expect(lead?.stage).toBe("contacted");
  });

  it("waits until the date the responder actually named", async () => {
    const conversation = await seedConversation({ threadId: "thread-ooo-date" });
    const gmail = fakeGmailRead();

    gmail.deliver({
      id: "msg-ooo-date",
      threadId: "thread-ooo-date",
      from: conversation.email,
      subject: "Out of office",
      headers: [{ name: "Auto-Submitted", value: "auto-replied" }],
      body: "On annual leave — back on 20 August.",
    });

    await sync(gmail);

    const enrollment = await data.enrollments.findById(conversation.enrollment.id);
    expect(enrollment?.nextRunAt?.toISOString().slice(0, 10)).toBe("2026-08-20");
  });

  it("counts an auto-reply out of the reply numbers", async () => {
    const conversation = await seedConversation({ threadId: "thread-auto" });
    const gmail = fakeGmailRead();

    gmail.deliver({
      id: "msg-auto",
      threadId: "thread-auto",
      from: conversation.email,
      subject: "Ticket #4192 received",
      headers: [{ name: "Precedence", value: "bulk" }],
      body: "Your message has been received.",
    });

    await sync(gmail);

    const activity = await data.activities.findFirst({
      where: (t) =>
        and(eq(t.leadId, conversation.lead.id), eq(t.type, "reply_classified")),
    });
    const metadata = activity?.metadata as Record<string, unknown> | null;
    expect(metadata?.countsAsReply).toBe(false);
    expect(metadata?.intent).toBe("auto_reply");
  });
});

describe("bounces", () => {
  it("suppresses the address and stops every enrolment on a hard bounce", async () => {
    const conversation = await seedConversation({ threadId: "thread-bounce" });

    // A second campaign for the same lead. §3.3 stops *every* sequence, and a
    // bounce is not negotiable by any campaign's own flag.
    const other = await data.campaigns.insert({
      name: "second campaign",
      status: "active",
      mailboxId: fixture.ids.mailboxes,
      stopOnReply: false,
    });
    const otherEnrollment = await data.enrollments.insert({
      campaignId: other.id,
      leadId: conversation.lead.id,
      status: "active",
      currentStep: 0,
      nextRunAt: NOW,
    });

    const gmail = fakeGmailRead();
    gmail.deliver({
      id: "msg-bounce",
      threadId: "thread-bounce-dsn",
      from: "Mail Delivery Subsystem <mailer-daemon@googlemail.com>",
      subject: "Delivery Status Notification (Failure)",
      body: "Your message could not be delivered.",
      deliveryStatus: hardDsn(conversation.email),
    });

    const result = await sync(gmail);

    expect(result.bouncesHandled).toBe(1);
    expect(result.repliesStored).toBe(0);

    const suppression = await data.suppressions.findFirst({
      where: (t) => eq(t.emailHash, hashEmail(conversation.email)),
    });
    expect(suppression?.reason).toBe("hard_bounce");

    expect((await data.enrollments.findById(conversation.enrollment.id))?.status).toBe(
      "stopped_bounced",
    );
    expect((await data.enrollments.findById(otherEnrollment.id))?.status).toBe(
      "stopped_bounced",
    );

    const pending = await data.messages.findById(conversation.pending.id);
    expect(pending?.status).toBe("skipped");
    expect(pending?.skipReason).toBe("bounced");

    expect((await data.leads.findById(conversation.lead.id))?.stage).toBe("bounced");

    // Attributed to the message that burned the address, for Phase 9.
    const events = await data.emailEvents.findMany({
      where: (t) => and(eq(t.messageId, conversation.sent.id), eq(t.type, "bounce")),
    });
    expect(events).toHaveLength(1);
  });

  it("keeps the address on a soft bounce — a full mailbox is not a dead one", async () => {
    const conversation = await seedConversation({ threadId: "thread-soft" });
    const gmail = fakeGmailRead();

    gmail.deliver({
      id: "msg-soft",
      threadId: "thread-soft-dsn",
      from: "mailer-daemon@googlemail.com",
      subject: "Delivery delayed",
      body: "Temporary failure.",
      deliveryStatus: softDsn(conversation.email),
    });

    await sync(gmail);

    const suppression = await data.suppressions.findFirst({
      where: (t) => eq(t.emailHash, hashEmail(conversation.email)),
    });
    expect(suppression).toBeUndefined();

    expect((await data.enrollments.findById(conversation.enrollment.id))?.status).toBe(
      "active",
    );
    expect((await data.leads.findById(conversation.lead.id))?.stage).toBe("contacted");
  });

  it("does not handle the same DSN twice", async () => {
    const conversation = await seedConversation({ threadId: "thread-bounce-twice" });
    const gmail = fakeGmailRead();

    const dsn = {
      id: "msg-bounce-twice",
      threadId: "thread-bounce-twice-dsn",
      from: "mailer-daemon@googlemail.com",
      subject: "Delivery Status Notification (Failure)",
      body: "Failed.",
      deliveryStatus: hardDsn(conversation.email),
    };

    gmail.deliver(dsn);
    await sync(gmail);

    gmail.deliver(dsn);
    const second = await sync(gmail);

    expect(second.duplicates).toBe(1);
    expect(second.bouncesHandled).toBe(0);

    const events = await data.emailEvents.findMany({
      where: (t) => and(eq(t.messageId, conversation.sent.id), eq(t.type, "bounce")),
    });
    expect(events).toHaveLength(1);
  });
});

describe("what is not stored", () => {
  it("discards mail that belongs to no lead — this is the operator's real inbox", async () => {
    const gmail = fakeGmailRead();
    const before = await data.leads.count();

    gmail.deliver({
      id: "msg-personal",
      threadId: "thread-personal",
      from: "accountant@unrelated.test",
      subject: "Your VAT return",
      body: "Please find attached.",
    });

    const result = await sync(gmail);

    expect(result.discarded).toBe(1);
    expect(result.repliesStored).toBe(0);
    // No lead was invented from the sender, and nothing was stored.
    expect(await data.leads.count()).toBe(before);
    expect(
      await data.replies.findFirst({
        where: (t) => eq(t.providerMessageId, "msg-personal"),
      }),
    ).toBeUndefined();
  });

  it("ignores the copy of our own sent mail that Gmail reports", async () => {
    const conversation = await seedConversation({ threadId: "thread-own" });
    const gmail = fakeGmailRead();

    gmail.deliver({
      id: "msg-own",
      threadId: "thread-own",
      from: "operator@agency.test",
      to: conversation.email,
      subject: "your new site",
      body: "Hi Sam",
      labelIds: ["SENT"],
    });

    const result = await sync(gmail);

    expect(result.repliesStored).toBe(0);
    expect(result.fetched).toBe(0);
  });

  it("refuses to sync a mailbox still holding a send-only grant", async () => {
    const sendOnly: Mailbox = {
      ...mailbox,
      grantedScopes: "openid email https://www.googleapis.com/auth/gmail.send",
    };

    const result = await syncMailbox(data, sendOnly, {
      gmail: fakeGmailRead(),
      now: NOW,
    });

    expect(result.skipped).toBe("no_read_scope");
    expect(result.fetched).toBe(0);
  });
});

describe("an expired history cursor", () => {
  it("falls back to a search and re-seeds the cursor", async () => {
    const conversation = await seedConversation({ threadId: "thread-expired" });
    const gmail = fakeGmailRead("5000");

    gmail.deliver({
      id: "msg-expired",
      threadId: "thread-expired",
      from: conversation.email,
      subject: "Re: your new site",
      body: "sure, send it",
    });
    gmail.expireHistory();

    const result = await sync(gmail, {
      provider: scriptedProvider([classification("positive")]),
    });

    expect(result.resynced).toBe(true);
    expect(result.repliesStored).toBe(1);

    // The cursor moved forward, so the next pass does not re-run the search.
    const after = await data.mailboxes.findById(fixture.ids.mailboxes);
    expect(after?.historyId).toBe(gmail.historyId);
    expect(after?.lastSyncedAt?.getTime()).toBe(NOW.getTime());
  });

  it("catches up over a search when the mailbox has no cursor at all", async () => {
    const conversation = await seedConversation({ threadId: "thread-fresh" });
    await data.mailboxes.update(fixture.ids.mailboxes, { historyId: null });

    const gmail = fakeGmailRead("7000");
    gmail.deliver({
      id: "msg-fresh",
      threadId: "thread-fresh",
      from: conversation.email,
      subject: "Re: your new site",
      body: "not for us, thanks",
    });

    const result = await sync(gmail, {
      provider: scriptedProvider([classification("not_interested", 0.93)]),
    });

    expect(result.repliesStored).toBe(1);
    expect((await data.leads.findById(conversation.lead.id))?.stage).toBe("lost");
  });
});

describe("a backlog larger than one pass", () => {
  it("does not advance the cursor past messages it did not process", async () => {
    // Storing the cursor would consume a delta whose tail was never read, and
    // those replies would be gone for good — Gmail keeps no second copy.
    const first = await seedConversation({ threadId: "thread-backlog-1" });
    const second = await seedConversation({ threadId: "thread-backlog-2" });
    const gmail = fakeGmailRead();

    gmail.deliver({
      id: "msg-backlog-1",
      threadId: "thread-backlog-1",
      from: first.email,
      subject: "Re: your new site",
      body: "yes",
    });
    gmail.deliver({
      id: "msg-backlog-2",
      threadId: "thread-backlog-2",
      from: second.email,
      subject: "Re: your new site",
      body: "yes",
    });

    const result = await sync(gmail, {
      maxMessages: 1,
      provider: scriptedProvider([classification("positive")]),
    });

    expect(result.repliesStored).toBe(1);

    const after = await data.mailboxes.findById(fixture.ids.mailboxes);
    expect(after?.historyId).toBe("1000");
  });
});

describe("classification confidence", () => {
  it("stops the sequence but holds the stage when the model is unsure", async () => {
    const conversation = await seedConversation({ threadId: "thread-unsure" });
    const gmail = fakeGmailRead();

    gmail.deliver({
      id: "msg-unsure",
      threadId: "thread-unsure",
      from: conversation.email,
      subject: "Re: your new site",
      body: "hmm",
    });

    await sync(gmail, {
      provider: scriptedProvider([classification("not_interested", 0.3, "one word")]),
    });

    // Stopped — any human reply stops the sequence.
    expect((await data.enrollments.findById(conversation.enrollment.id))?.status).toBe(
      "stopped_replied",
    );
    // But not moved to `lost` on a coin flip.
    expect((await data.leads.findById(conversation.lead.id))?.stage).toBe("replied");

    const tasks = await data.tasks.findMany({
      where: (t) =>
        and(eq(t.leadId, conversation.lead.id), eq(t.type, "confirm_reply_intent")),
    });
    expect(tasks).toHaveLength(1);
  });

  it("stops rather than reschedules when it is unsure the mail was automatic", async () => {
    // Guessing "vacation responder" and being wrong means continuing to mail
    // someone who actually replied. The safe direction is to stop.
    const conversation = await seedConversation({ threadId: "thread-hedge" });
    const gmail = fakeGmailRead();

    gmail.deliver({
      id: "msg-hedge",
      threadId: "thread-hedge",
      from: conversation.email,
      subject: "Re: your new site",
      body: "away",
    });

    await sync(gmail, {
      provider: scriptedProvider([classification("out_of_office", 0.4, "ambiguous")]),
    });

    expect((await data.enrollments.findById(conversation.enrollment.id))?.status).toBe(
      "stopped_replied",
    );
  });

  it("repairs an unparseable first answer rather than failing", async () => {
    const conversation = await seedConversation({ threadId: "thread-repair" });
    const gmail = fakeGmailRead();

    gmail.deliver({
      id: "msg-repair",
      threadId: "thread-repair",
      from: conversation.email,
      subject: "Re: your new site",
      body: "yes please",
    });

    const provider = scriptedProvider([
      "Sure! The sender seems interested.",
      classification("positive", 0.9),
    ]);

    await sync(gmail, { provider });

    expect(provider.calls).toHaveLength(2);
    const reply = await data.replies.findFirst({
      where: (t) => eq(t.providerMessageId, "msg-repair"),
    });
    expect(reply?.intent).toBe("positive");
  });
});

describe("corrections", () => {
  it("applies the new intent and records the correction as training signal", async () => {
    const conversation = await seedConversation({ threadId: "thread-correct" });
    const gmail = fakeGmailRead();

    gmail.deliver({
      id: "msg-correct",
      threadId: "thread-correct",
      from: conversation.email,
      subject: "Re: your new site",
      body: "take me off your list",
    });

    await sync(gmail, {
      provider: scriptedProvider([classification("not_interested", 0.85, "declined")]),
    });

    const reply = await data.replies.findFirst({
      where: (t) => eq(t.providerMessageId, "msg-correct"),
    });
    if (!reply) throw new Error("expected the reply to be stored");
    expect(reply.intent).toBe("not_interested");

    const result = await correctReplyIntent(data, {
      replyId: reply.id,
      intent: "unsubscribe_request",
    });
    expect(result.kind).toBe("corrected");

    // The correction is *applied*, not merely recorded: §3.2 says an unsubscribe
    // in a reply is honoured exactly as a link click is.
    const suppression = await data.suppressions.findFirst({
      where: (t) => eq(t.emailHash, hashEmail(conversation.email)),
    });
    expect(suppression?.reason).toBe("unsubscribed");

    const lead = await data.leads.findById(conversation.lead.id);
    expect(lead?.doNotContact).toBe(true);
    expect(lead?.stage).toBe("unsubscribed");

    // §8: "corrections are logged as training signal" — on the generation,
    // where Phase 4 already tracks acceptance and edits.
    const generations = await data.aiGenerations.findMany({
      where: (t) => eq(t.leadId, conversation.lead.id),
    });
    const generation = generations.at(-1);
    expect(generation?.accepted).toBe(false);
    expect(generation?.edited).toBe(true);
    expect((generation?.output as Record<string, unknown>).correctedTo).toBe(
      "unsubscribe_request",
    );
    expect((generation?.output as Record<string, unknown>).correctedFrom).toBe(
      "not_interested",
    );

    const reclassified = await data.activities.findFirst({
      where: (t) =>
        and(eq(t.leadId, conversation.lead.id), eq(t.type, "reply_reclassified")),
    });
    expect(reclassified).toBeDefined();
  });

  it("does nothing when the label is already what was asked for", async () => {
    const conversation = await seedConversation({ threadId: "thread-noop" });
    const gmail = fakeGmailRead();

    gmail.deliver({
      id: "msg-noop",
      threadId: "thread-noop",
      from: conversation.email,
      subject: "Re: your new site",
      body: "sounds good",
    });

    await sync(gmail, { provider: scriptedProvider([classification("positive")]) });

    const reply = await data.replies.findFirst({
      where: (t) => eq(t.providerMessageId, "msg-noop"),
    });
    if (!reply) throw new Error("expected the reply to be stored");

    const result = await correctReplyIntent(data, {
      replyId: reply.id,
      intent: "positive",
    });
    expect(result.kind).toBe("unchanged");

    const reclassified = await data.activities.findMany({
      where: (t) =>
        and(eq(t.leadId, conversation.lead.id), eq(t.type, "reply_reclassified")),
    });
    expect(reclassified).toHaveLength(0);
  });
});

describe("stop-on-reply respects each campaign's own flag", () => {
  it("leaves a campaign running when it has asked not to be stopped", async () => {
    const conversation = await seedConversation({
      threadId: "thread-flag",
      stopOnReply: false,
    });
    const gmail = fakeGmailRead();

    gmail.deliver({
      id: "msg-flag",
      threadId: "thread-flag",
      from: conversation.email,
      subject: "Re: your new site",
      body: "who else have you worked with?",
    });

    await sync(gmail, {
      provider: scriptedProvider([
        classification("objection", 0.88, "asks for references"),
      ]),
    });

    // §4's per-campaign flag is honoured on the reply path — and only there.
    const enrollment = await data.enrollments.findById(conversation.enrollment.id);
    expect(enrollment?.status).toBe("active");

    // The lead still advanced, because they really did reply.
    expect((await data.leads.findById(conversation.lead.id))?.stage).toBe("replied");
  });
});
