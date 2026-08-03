import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import type { GmailClient } from "@/server/clients/google";
import { signLinkToken, verifyLinkToken } from "@/server/crypto/links";
import { sendCountForDate } from "@/server/db/queries/sending";
import { setSendingPaused, updateWorkspaceSettings } from "@/server/db/queries/workspace";
import { scopedDb, type ScopedDb } from "@/server/db/scoped";
import { hashEmail } from "@/server/leads/suppression";
import { decodeMimeMessage } from "@/server/mail/mime";
import { storeTokens } from "@/server/sending/mailbox";
import { recordOpen } from "@/server/sending/opens";
import { sendMessage } from "@/server/sending/send";
import { recordUnsubscribe } from "@/server/sending/unsubscribe";

import { dropWorkspace, seedWorkspace, type WorkspaceFixture } from "./fixtures";

/**
 * Phase 5's Definition of Done, against a real database and a fake Gmail:
 *
 *  - "A test proves the daily cap holds under 20 concurrent send jobs."
 *  - "Suppressed addresses are never sent to."
 *  - "The kill switch halts sending within one worker tick."
 *
 * The Gmail client is the only thing faked. Everything else — the counter's
 * `INSERT … ON CONFLICT`, the status transition that claims a message, the
 * suppression lookup, the audit rows — runs against Postgres, because those are
 * exactly the parts whose behaviour under concurrency cannot be reasoned about
 * from the code alone. §2 forbids a mocked database for the same reason.
 */

/** Records every send and answers like Gmail would. */
function fakeGmail(): GmailClient & { sent: { raw: string }[] } {
  const sent: { raw: string }[] = [];
  return {
    sent,
    async send(request) {
      sent.push({ raw: request.raw });
      const n = sent.length;
      return { messageId: `provider-msg-${n}`, threadId: `provider-thread-${n}` };
    },
  };
}

/** Always inside the window, on every day, so only the cap is under test. */
const ALWAYS_OPEN = {
  windowStart: 0,
  windowEnd: 1440,
  sendingDays: [1, 2, 3, 4, 5, 6, 7],
  timezone: "UTC",
} as const;

let fixture: WorkspaceFixture;
let data: ScopedDb;

/**
 * Puts the workspace in a state where a send would actually succeed: a postal
 * address (§3.2 blocks sending without one), a healthy mailbox with a token,
 * and an always-open window.
 */
async function prepare(dailyCap: number): Promise<void> {
  await updateWorkspaceSettings(fixture.workspaceId, {
    postalAddress: "Acme Ltd, 12 Example Street, London EC1A 1AA",
    timezone: "UTC",
  });
  await setSendingPaused(fixture.workspaceId, false);

  await data.mailboxes.update(fixture.ids.mailboxes, {
    ...ALWAYS_OPEN,
    sendingDays: [...ALWAYS_OPEN.sendingDays],
    dailyCap,
    // Null, not a date: the warm-up ramp would otherwise cap the day at 10 and
    // mask whatever `dailyCap` is set to here.
    warmupStartedAt: null,
    status: "healthy",
  });

  await storeTokens(data, fixture.ids.mailboxes, {
    accessToken: "test-access-token",
    refreshToken: "test-refresh-token",
    expiresAt: new Date(Date.now() + 60 * 60_000),
    scope: "https://www.googleapis.com/auth/gmail.send",
  });
}

/**
 * A fresh lead plus an approved, sendable message for it.
 *
 * @param domain Overridden only by the domain-suppression test. A whole-domain
 *   block written against the shared domain would silently suppress every lead
 *   seeded afterwards, and the tests that follow would pass or fail for a
 *   reason unrelated to what they assert.
 */
async function seedMessage(
  index: number,
  domain = "example.test",
): Promise<{ messageId: string; leadId: string }> {
  const lead = await data.leads.insert({
    firstName: "Send",
    lastName: `Target${index}`,
    email: `target-${index}-${fixture.slug}@${domain}`,
    source: "manual",
    consentBasis: "legitimate_interest",
    stage: "ready",
  });

  const message = await data.messages.insert({
    leadId: lead.id,
    status: "scheduled",
    subject: `Quick question ${index}`,
    bodyText: "Hi there,\n\nShort note about your checkout.\n\nAkhil",
    // A human approver: `sendMessage` only consults Phase 4's auto-send gate
    // for messages nobody signed off on.
    approvedBy: fixture.userId,
    approvedAt: new Date(),
    idempotencyKey: `test:${fixture.slug}:${index}`,
  });

  return { messageId: message.id, leadId: lead.id };
}

/**
 * Decodes every base64 body part of a multipart message and joins them.
 *
 * The text and HTML parts are both base64-encoded, so a `toContain` against the
 * raw message can only ever see the headers — and would pass just as happily
 * against a message whose footer was empty.
 */
function decodeParts(raw: string): string {
  const boundary = /boundary="([^"]+)"/.exec(raw)?.[1];
  if (!boundary) return raw;

  return raw
    .split(`--${boundary}`)
    .slice(1, -1)
    .map((part) => {
      const blank = part.indexOf("\r\n\r\n");
      if (blank === -1) return "";
      return Buffer.from(part.slice(blank + 4).replace(/\s+/g, ""), "base64").toString(
        "utf8",
      );
    })
    .join("\n");
}

async function counterToday(): Promise<number> {
  return sendCountForDate({
    workspaceId: fixture.workspaceId,
    mailboxId: fixture.ids.mailboxes,
    date: new Date().toISOString().slice(0, 10),
  });
}

beforeAll(async () => {
  fixture = await seedWorkspace("send");
  data = scopedDb(fixture.workspaceId, fixture.actor);
});

afterAll(async () => {
  await dropWorkspace(fixture.workspaceId);
});

beforeEach(async () => {
  // The counter is per (mailbox, date), so it survives between tests in the
  // same run and has to be cleared or the second test starts at the cap.
  const counters = await data.dailySendCounters.findMany();
  for (const counter of counters) await data.dailySendCounters.delete(counter.id);
});

describe("daily cap under concurrency", () => {
  /**
   * §8 Phase 5's DoD, stated exactly: twenty jobs, one mailbox, a cap of five.
   *
   * The interesting failure this catches is the read-modify-write one. A
   * `SELECT count → if under cap → UPDATE` would let all twenty read "0 of 5"
   * before any of them wrote, and all twenty would send. The single atomic
   * `INSERT … ON CONFLICT DO UPDATE … WHERE sent_count < limit` cannot: the
   * conflicting statements serialise on the same row lock.
   */
  it("never exceeds the cap when 20 jobs run at once", async () => {
    const cap = 5;
    await prepare(cap);

    const gmail = fakeGmail();
    const messages = await Promise.all(
      Array.from({ length: 20 }, (_, i) => seedMessage(i)),
    );

    const outcomes = await Promise.all(
      messages.map(({ messageId }) =>
        // `ignoreSpacing`: the jitter would otherwise defer nineteen of the
        // twenty on the first tick, and the cap — not the pacing — is what is
        // under test here.
        sendMessage(data, messageId, { gmail, ignoreSpacing: true }),
      ),
    );

    const sent = outcomes.filter((o) => o.kind === "sent");
    const skipped = outcomes.filter((o) => o.kind === "skipped");

    expect(sent).toHaveLength(cap);
    expect(skipped).toHaveLength(20 - cap);
    // The count that actually matters: Gmail was called exactly `cap` times.
    expect(gmail.sent).toHaveLength(cap);
    expect(await counterToday()).toBe(cap);

    for (const outcome of skipped) {
      expect(outcome.kind === "skipped" && outcome.reason).toBe("daily_cap");
    }

    // §5: "never a silent drop" — every refusal is on the row and in the
    // timeline, not merely absent from the sent list.
    const rows = await data.messages.findMany({
      where: (t) => eq(t.status, "skipped"),
    });
    expect(rows.length).toBeGreaterThanOrEqual(20 - cap);
    for (const row of rows) expect(row.skipReason).toBe("daily_cap");
  });

  it("refuses every send when the cap is zero", async () => {
    // The one case the upsert cannot express on its own: with no counter row
    // yet, `ON CONFLICT` never fires and the insert would grant a send.
    await prepare(0);

    const gmail = fakeGmail();
    const { messageId } = await seedMessage(100);

    const outcome = await sendMessage(data, messageId, { gmail, ignoreSpacing: true });

    expect(outcome.kind).toBe("skipped");
    expect(gmail.sent).toHaveLength(0);
    expect(await counterToday()).toBe(0);
  });
});

describe("suppression", () => {
  /**
   * §3.2: the check happens "immediately before the API call — not at enrolment
   * time", because the list changes in between. This test enrols first and
   * suppresses afterwards, which is the ordering that catches a check made too
   * early.
   */
  it("never sends to a suppressed address", async () => {
    await prepare(50);

    const gmail = fakeGmail();
    const { messageId, leadId } = await seedMessage(200);

    const lead = await data.leads.findById(leadId);
    expect(lead?.email).toBeTruthy();

    await data.suppressions.insert({
      emailHash: hashEmail(lead?.email ?? ""),
      reason: "unsubscribed",
    });

    const outcome = await sendMessage(data, messageId, { gmail, ignoreSpacing: true });

    expect(outcome).toMatchObject({ kind: "skipped", reason: "suppressed" });
    expect(gmail.sent).toHaveLength(0);
    // No slot was consumed: a refusal must not cost the mailbox a send.
    expect(await counterToday()).toBe(0);
  });

  it("never sends to a domain-suppressed address", async () => {
    await prepare(50);

    const gmail = fakeGmail();
    const { messageId, leadId } = await seedMessage(201, "blocked-domain.test");
    const lead = await data.leads.findById(leadId);

    // The whole-domain sentinel: sha256 of "@domain", not of any address.
    await data.suppressions.insert({
      emailHash: hashEmail("@blocked-domain.test"),
      domain: "blocked-domain.test",
      reason: "competitor",
    });

    const outcome = await sendMessage(data, messageId, { gmail, ignoreSpacing: true });

    expect(lead?.email).toContain("@blocked-domain.test");
    expect(outcome).toMatchObject({ kind: "skipped", reason: "suppressed" });
    expect(gmail.sent).toHaveLength(0);
  });

  it("never sends to a do-not-contact lead", async () => {
    await prepare(50);

    const gmail = fakeGmail();
    const { messageId, leadId } = await seedMessage(202);
    await data.leads.update(leadId, { doNotContact: true });

    const outcome = await sendMessage(data, messageId, { gmail, ignoreSpacing: true });

    expect(outcome).toMatchObject({ kind: "skipped", reason: "do_not_contact" });
    expect(gmail.sent).toHaveLength(0);
  });
});

describe("kill switch", () => {
  /**
   * §3.3: "A global kill switch that halts all sending, respected by the worker
   * within one tick."
   *
   * "Within one tick" is the claim under test. The switch is thrown *after* the
   * job would have been queued and immediately before the next send, and the
   * next send must already see it — which is only true because the flag is read
   * per send rather than cached when the worker started.
   */
  it("halts the very next send", async () => {
    await prepare(50);

    const gmail = fakeGmail();
    const first = await seedMessage(300);
    const second = await seedMessage(301);

    const before = await sendMessage(data, first.messageId, {
      gmail,
      ignoreSpacing: true,
    });
    expect(before.kind).toBe("sent");

    await setSendingPaused(fixture.workspaceId, true);

    const after = await sendMessage(data, second.messageId, {
      gmail,
      ignoreSpacing: true,
    });

    expect(after).toMatchObject({ kind: "skipped", reason: "kill_switch" });
    expect(gmail.sent).toHaveLength(1);
    expect(await counterToday()).toBe(1);

    await setSendingPaused(fixture.workspaceId, false);
  });

  it("halts every job in a concurrent batch", async () => {
    await prepare(50);
    await setSendingPaused(fixture.workspaceId, true);

    const gmail = fakeGmail();
    const messages = await Promise.all(
      Array.from({ length: 10 }, (_, i) => seedMessage(400 + i)),
    );

    const outcomes = await Promise.all(
      messages.map(({ messageId }) =>
        sendMessage(data, messageId, { gmail, ignoreSpacing: true }),
      ),
    );

    expect(gmail.sent).toHaveLength(0);
    for (const outcome of outcomes) {
      expect(outcome).toMatchObject({ kind: "skipped", reason: "kill_switch" });
    }

    await setSendingPaused(fixture.workspaceId, false);
  });
});

describe("what actually goes on the wire", () => {
  it("carries the unsubscribe header, the postal address and no pixel by default", async () => {
    await prepare(50);

    const gmail = fakeGmail();
    const { messageId } = await seedMessage(500);

    const outcome = await sendMessage(data, messageId, { gmail, ignoreSpacing: true });
    expect(outcome.kind).toBe("sent");

    const raw = decodeMimeMessage(gmail.sent[0]?.raw ?? "");

    // §3.2's mandatory headers, which are readable as-is.
    expect(raw).toContain("List-Unsubscribe:");
    expect(raw).toContain("List-Unsubscribe-Post: List-Unsubscribe=One-Click");
    expect(raw).toContain("/api/u/");

    // The bodies are `Content-Transfer-Encoding: base64`, so asserting against
    // the raw message would silently pass on an empty footer. Decode them.
    const bodies = decodeParts(raw);
    expect(bodies).toContain("12 Example Street");
    expect(bodies).toContain("Unsubscribe");

    // Open tracking is opt-in per campaign and this message has no campaign.
    expect(bodies).not.toContain("/api/t/");
    expect(raw).not.toContain("/api/t/");
  });

  it("records the send on the message, the counter and the timeline", async () => {
    await prepare(50);

    const gmail = fakeGmail();
    const { messageId, leadId } = await seedMessage(501);

    await sendMessage(data, messageId, { gmail, ignoreSpacing: true });

    const message = await data.messages.findById(messageId);
    expect(message?.status).toBe("sent");
    expect(message?.providerMessageId).toBe("provider-msg-1");
    expect(message?.sentAt).toBeInstanceOf(Date);

    const lead = await data.leads.findById(leadId);
    expect(lead?.stage).toBe("contacted");

    const activities = await data.activities.findMany({
      where: (t) => eq(t.leadId, leadId),
    });
    expect(activities.some((a) => a.type === "email_sent")).toBe(true);
  });

  it("does not send the same message twice", async () => {
    await prepare(50);

    const gmail = fakeGmail();
    const { messageId } = await seedMessage(502);

    const first = await sendMessage(data, messageId, { gmail, ignoreSpacing: true });
    const second = await sendMessage(data, messageId, { gmail, ignoreSpacing: true });

    // §0 rule 7: the status transition is the claim, so a redelivered job finds
    // the row already out of `scheduled` and stops.
    expect(first.kind).toBe("sent");
    expect(second.kind).toBe("already_claimed");
    expect(gmail.sent).toHaveLength(1);
    expect(await counterToday()).toBe(1);
  });
});

describe("unsubscribe", () => {
  it("suppresses, stops enrolments and blocks the next send", async () => {
    await prepare(50);

    const gmail = fakeGmail();
    const { messageId, leadId } = await seedMessage(600);

    const campaign = await data.campaigns.findById(fixture.ids.campaigns);
    const enrollment = await data.enrollments.insert({
      campaignId: campaign?.id ?? fixture.ids.campaigns,
      leadId,
      status: "active",
      nextRunAt: new Date(Date.now() + 86_400_000),
    });

    const result = await recordUnsubscribe(
      data,
      { workspaceId: fixture.workspaceId, leadId, messageId },
      "one_click",
    );

    expect(result.alreadySuppressed).toBe(false);
    expect(result.enrollmentsStopped).toBe(1);

    const lead = await data.leads.findById(leadId);
    expect(lead?.doNotContact).toBe(true);
    expect(lead?.stage).toBe("unsubscribed");

    const stopped = await data.enrollments.findById(enrollment.id);
    expect(stopped?.status).toBe("stopped_unsubscribed");
    expect(stopped?.nextRunAt).toBeNull();

    const outcome = await sendMessage(data, messageId, { gmail, ignoreSpacing: true });
    expect(outcome).toMatchObject({ kind: "skipped" });
    expect(gmail.sent).toHaveLength(0);
  });

  it("is idempotent — the second click is not an error", async () => {
    const { leadId } = await seedMessage(601);
    const claims = { workspaceId: fixture.workspaceId, leadId };

    const first = await recordUnsubscribe(data, claims, "confirmed_link");
    const second = await recordUnsubscribe(data, claims, "one_click");

    expect(first.alreadySuppressed).toBe(false);
    expect(second.alreadySuppressed).toBe(true);

    // One suppression row, not two: the unique index decided, not a pre-check.
    const lead = await data.leads.findById(leadId);
    const rows = await data.suppressions.findMany({
      where: (t) => eq(t.emailHash, hashEmail(lead?.email ?? "")),
    });
    expect(rows).toHaveLength(1);
  });

  it("accepts a token minted by the link signer and refuses a tampered one", async () => {
    const { leadId, messageId } = await seedMessage(602);
    const claims = { workspaceId: fixture.workspaceId, leadId, messageId };

    const token = signLinkToken("unsubscribe", claims);
    expect(verifyLinkToken("unsubscribe", token)).toEqual({ ok: true, claims });

    // The same claims signed for the pixel must not work here, or a tracking
    // URL could be replayed to unsubscribe someone who never asked.
    const pixelToken = signLinkToken("open", claims);
    expect(verifyLinkToken("unsubscribe", pixelToken)).toEqual({
      ok: false,
      reason: "wrong_purpose",
    });
  });
});

describe("open tracking", () => {
  it("records the first open, advances the stage, and dedupes within the minute", async () => {
    await prepare(50);

    const gmail = fakeGmail();
    const { messageId, leadId } = await seedMessage(700);
    await sendMessage(data, messageId, { gmail, ignoreSpacing: true });

    const claims = { workspaceId: fixture.workspaceId, leadId, messageId };
    const at = new Date("2026-08-03T10:00:30.000Z");

    const first = await recordOpen(data, claims, { ip: "203.0.113.7", userAgent: "Mail", now: at });
    expect(first).toEqual({ kind: "first" });

    const lead = await data.leads.findById(leadId);
    expect(lead?.stage).toBe("opened");

    // §4: opens dedupe on (messageId, type, minute). Same minute, different
    // second — a mail client rendering the message twice, not two reads.
    const again = await recordOpen(data, claims, {
      ip: "203.0.113.7",
      userAgent: "Mail",
      now: new Date("2026-08-03T10:00:59.000Z"),
    });
    expect(again).toEqual({ kind: "duplicate" });

    // The next minute is a real second event, and does not move the stage back.
    const later = await recordOpen(data, claims, {
      ip: "203.0.113.7",
      userAgent: "Mail",
      now: new Date("2026-08-03T10:01:05.000Z"),
    });
    expect(later).toEqual({ kind: "repeat" });

    const events = await data.emailEvents.findMany({
      where: (t) => eq(t.messageId, messageId),
    });
    expect(events.filter((e) => e.type === "open")).toHaveLength(2);
  });

  it("ignores a token naming a message from another workspace", async () => {
    const other = await seedWorkspace("send-other");
    try {
      const otherData = scopedDb(other.workspaceId, other.actor);

      // A token carrying this workspace's id but another's message id. Scoped
      // reads make the message invisible, so nothing is written.
      const outcome = await recordOpen(
        data,
        {
          workspaceId: fixture.workspaceId,
          leadId: other.ids.leads,
          messageId: other.ids.messages,
        },
        { ip: null, userAgent: null },
      );

      expect(outcome).toEqual({ kind: "unknown_message" });

      const events = await otherData.emailEvents.findMany({
        where: (t) => eq(t.messageId, other.ids.messages),
      });
      expect(events.filter((e) => e.type === "open")).toHaveLength(0);
    } finally {
      await dropWorkspace(other.workspaceId);
    }
  });
});
