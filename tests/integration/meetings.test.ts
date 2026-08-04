import { createHmac } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, asc, eq } from "drizzle-orm";

import {
  calcomEventKey,
  parseCalcomWebhook,
  verifyCalcomSignature,
} from "@/server/clients/calcom";
import { signLinkToken } from "@/server/crypto/links";
import { db } from "@/server/db";
import { pastMeetings, upcomingMeetings } from "@/server/db/queries/meetings";
import {
  CALCOM_PROVIDER,
  claimWebhookEvent,
  getWebhookEvent,
  markWebhookProcessed,
} from "@/server/db/queries/webhooks";
import { scopedDb, type ScopedDb } from "@/server/db/scoped";
import { webhookEvents } from "@/server/db/schema";
import { applyCalcomEvent } from "@/server/meetings/apply";
import { buildBookingLink, REF_PARAM } from "@/server/meetings/booking-link";
import { tickMeetings } from "@/server/meetings/tick";

import { dropWorkspace, seedWorkspace, type WorkspaceFixture } from "./fixtures";

/**
 * Phase 8's Definition of Done, against a real database — `PLAN.md` §8:
 *
 *  - "A replayed webhook creates exactly one meeting."
 *  - "Cancellation reverts the lead stage and reopens follow-up."
 *
 * Both are claims about *constraints*, not about code paths, which is why they
 * are proven here rather than in a unit test with a fake repository. The first
 * is the unique index on `webhook_events`; the second is the interaction of
 * `stage.ts`, the task table's partial unique index, and the deliberate absence
 * of any write to `enrollments`.
 *
 * The clock is a parameter throughout, as in `campaigns.test.ts` and
 * `inbox.test.ts`, so reminders and outcome prompts are asserted against a known
 * instant rather than wall-clock arithmetic.
 */

let fixture: WorkspaceFixture;
let data: ScopedDb;

const NOW = new Date("2026-08-04T09:00:00.000Z");
const SECRET = "test-calcom-secret";

/** The uid of the booking each test creates. Unique per test to avoid collisions. */
let uid: string;

/* -------------------------------------------------------------------------
 * Helpers
 * ---------------------------------------------------------------------- */

function bookingBody(trigger: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    triggerEvent: trigger,
    createdAt: NOW.toISOString(),
    payload: {
      uid,
      title: "30 min intro",
      startTime: "2026-08-06T13:00:00.000Z",
      endTime: "2026-08-06T13:30:00.000Z",
      attendees: [{ email: "someone-else@personal.test", name: "Sam Patel" }],
      metadata: {
        ref: signLinkToken("booking", {
          workspaceId: fixture.workspaceId,
          leadId: fixture.ids.leads,
        }),
      },
      ...overrides,
    },
  });
}

/**
 * Everything the route handler does, minus Next's request plumbing: verify,
 * claim, parse, apply. Split out so a test can call the claim twice — which is
 * exactly what a replayed delivery is.
 */
async function deliver(body: string): Promise<{ claimed: boolean; applied: boolean }> {
  const signature = createHmac("sha256", SECRET).update(body, "utf8").digest("hex");
  expect(verifyCalcomSignature(body, signature, SECRET)).toBe(true);

  const payload: unknown = JSON.parse(body);
  const parsed = parseCalcomWebhook(payload);
  if (!parsed.ok) throw new Error(`fixture payload did not parse: ${parsed.message}`);

  const claim = await claimWebhookEvent({
    provider: CALCOM_PROVIDER,
    externalId: calcomEventKey(parsed.event.trigger, parsed.event.uid, body),
    payload,
  });

  // The worker's guard: a delivery already claimed is not applied again.
  if (!claim.claimed) return { claimed: false, applied: false };

  const stored = await getWebhookEvent(claim.id);
  expect(stored?.processedAt).toBeNull();

  await applyCalcomEvent(data, { event: parsed.event, now: NOW });
  await markWebhookProcessed(claim.id);

  return { claimed: true, applied: true };
}

function meetingsFor(leadId: string) {
  return data.meetings.findMany({
    where: (t) => eq(t.leadId, leadId),
    orderBy: (t) => asc(t.createdAt),
  });
}

/**
 * The one meeting this test created, or a failure.
 *
 * A `?? ""` fallback would turn a missing meeting into `invalid input syntax
 * for type uuid`, which says nothing about what actually went wrong.
 */
async function meetingByUid(externalId: string) {
  const found = await data.meetings.findFirst({
    where: (t) => eq(t.externalId, externalId),
  });
  if (!found) throw new Error(`no meeting with externalId ${externalId}`);
  return found;
}

/** Every meeting in the workspace, gone. Runs between tests — see `beforeEach`. */
async function clearMeetings(): Promise<void> {
  for (const meeting of await data.meetings.findMany({})) {
    // Tasks cascade from the meeting, so the reminder and outcome rows go too.
    await data.meetings.delete(meeting.id, "test.cleanup");
  }
}

/* -------------------------------------------------------------------------
 * Suite
 * ---------------------------------------------------------------------- */

beforeAll(async () => {
  fixture = await seedWorkspace("meetings");
  data = scopedDb(fixture.workspaceId, fixture.actor);
});

afterAll(async () => {
  await dropWorkspace(fixture.workspaceId);
  await db.delete(webhookEvents).where(eq(webhookEvents.provider, CALCOM_PROVIDER));
});

beforeEach(async () => {
  uid = `bk_${Math.random().toString(36).slice(2, 10)}`;

  // The fixture seeds a meeting of its own, and each test leaves its own
  // behind. `meeting.tick` counts every live meeting in the workspace, so
  // without this the counts below would measure the whole file's history.
  await clearMeetings();

  // Reset the lead to a pre-booking stage so each test starts from the same place.
  await data.leads.update(fixture.ids.leads, { stage: "positive" }, "test.reset");
});

describe("a replayed webhook creates exactly one meeting", () => {
  it("claims the first delivery and refuses the second", async () => {
    const body = bookingBody("BOOKING_CREATED");

    const first = await deliver(body);
    const second = await deliver(body);

    expect(first.claimed).toBe(true);
    // The unique index on (provider, external_id) is what refuses it — not a
    // check in the handler. §0 rule 7.
    expect(second.claimed).toBe(false);

    const rows = await db
      .select({ id: webhookEvents.id })
      .from(webhookEvents)
      .where(
        and(
          eq(webhookEvents.provider, CALCOM_PROVIDER),
          eq(webhookEvents.externalId, calcomEventKey("BOOKING_CREATED", uid, body)),
        ),
      );
    expect(rows).toHaveLength(1);

    const meetings = (await meetingsFor(fixture.ids.leads)).filter(
      (meeting) => meeting.externalId === uid,
    );
    expect(meetings).toHaveLength(1);
  });

  it("survives the guard being bypassed, because the meeting index also holds", async () => {
    // Belt and braces: if two workers somehow both got past the claim, the
    // unique index on (workspaceId, provider, externalId) still yields one row.
    const body = bookingBody("BOOKING_CREATED");
    const parsed = parseCalcomWebhook(JSON.parse(body));
    if (!parsed.ok) throw new Error("unparseable fixture");

    await applyCalcomEvent(data, { event: parsed.event, now: NOW });
    await applyCalcomEvent(data, { event: parsed.event, now: NOW });

    const meetings = (await meetingsFor(fixture.ids.leads)).filter(
      (meeting) => meeting.externalId === uid,
    );
    expect(meetings).toHaveLength(1);
  });

  it("matches the lead by the signed ref, not by the attendee address", async () => {
    // The attendee books from `someone-else@personal.test`, which belongs to no
    // lead. Without the ref this booking would be unmatched.
    await deliver(bookingBody("BOOKING_CREATED"));

    const meetings = (await meetingsFor(fixture.ids.leads)).filter(
      (meeting) => meeting.externalId === uid,
    );
    expect(meetings[0]?.leadId).toBe(fixture.ids.leads);
    expect(meetings[0]?.attendeeEmail).toBe("someone-else@personal.test");
  });

  it("moves the lead to meeting_scheduled and writes a timeline entry", async () => {
    await deliver(bookingBody("BOOKING_CREATED"));

    const lead = await data.leads.findById(fixture.ids.leads);
    expect(lead?.stage).toBe("meeting_scheduled");

    const activities = await data.activities.findMany({
      where: (t) => and(eq(t.leadId, fixture.ids.leads), eq(t.type, "meeting_booked")),
    });
    expect(activities.length).toBeGreaterThan(0);
  });

  it("keeps one row when a booking is rescheduled", async () => {
    await deliver(bookingBody("BOOKING_CREATED"));

    const newUid = `${uid}_moved`;
    const moved = JSON.stringify({
      triggerEvent: "BOOKING_RESCHEDULED",
      payload: {
        uid: newUid,
        rescheduleUid: uid,
        title: "30 min intro",
        startTime: "2026-08-07T15:00:00.000Z",
        endTime: "2026-08-07T15:30:00.000Z",
        attendees: [{ email: "someone-else@personal.test" }],
      },
    });
    await deliver(moved);

    const meetings = (await meetingsFor(fixture.ids.leads)).filter((meeting) =>
      [uid, newUid].includes(meeting.externalId),
    );

    // One booking that moved is one meeting, following the reschedule chain to
    // the newest uid.
    expect(meetings).toHaveLength(1);
    expect(meetings[0]?.externalId).toBe(newUid);
    expect(meetings[0]?.startAt.toISOString()).toBe("2026-08-07T15:00:00.000Z");
    expect(meetings[0]?.status).toBe("rescheduled");
  });
});

describe("cancellation reverts the lead stage and reopens follow-up", () => {
  it("moves the lead back to positive and raises a task", async () => {
    await deliver(bookingBody("BOOKING_CREATED"));
    expect((await data.leads.findById(fixture.ids.leads))?.stage).toBe(
      "meeting_scheduled",
    );

    await deliver(
      bookingBody("BOOKING_CANCELLED", { cancellationReason: "Something came up" }),
    );

    const lead = await data.leads.findById(fixture.ids.leads);
    expect(lead?.stage).toBe("positive");

    const meeting = await meetingByUid(uid);
    expect(meeting.status).toBe("cancelled");

    const tasks = await data.tasks.findMany({
      where: (t) => and(eq(t.meetingId, meeting.id), eq(t.type, "meeting_cancelled")),
    });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.completedAt).toBeNull();
  });

  it("does NOT restart the cold sequence", async () => {
    // The decision recorded in `DECISIONS.md` D42, and the reason this
    // assertion is on `enrollments` rather than on a log line: dropping someone
    // who just cancelled a call back into an automated drip is the most
    // tone-deaf thing this product could do.
    const before = await data.enrollments.findMany({
      where: (t) => eq(t.leadId, fixture.ids.leads),
    });

    await deliver(bookingBody("BOOKING_CREATED"));
    await deliver(bookingBody("BOOKING_CANCELLED"));

    const after = await data.enrollments.findMany({
      where: (t) => eq(t.leadId, fixture.ids.leads),
    });

    expect(after).toHaveLength(before.length);
    for (const [index, row] of after.entries()) {
      const original = before[index];
      expect(row.status).toBe(original?.status);
      expect(row.currentStep).toBe(original?.currentStep);
      expect(row.nextRunAt?.toISOString() ?? null).toBe(
        original?.nextRunAt?.toISOString() ?? null,
      );
    }
  });

  it("does not pull a won lead back", async () => {
    await deliver(bookingBody("BOOKING_CREATED"));
    await data.leads.update(fixture.ids.leads, { stage: "won" }, "test.closed");

    await deliver(bookingBody("BOOKING_CANCELLED"));

    // The deal closed after the call and the calendar entry was tidied up.
    // Reverting that would quietly delete a customer.
    expect((await data.leads.findById(fixture.ids.leads))?.stage).toBe("won");
  });

  it("does not raise a second task when the cancellation is redelivered", async () => {
    await deliver(bookingBody("BOOKING_CREATED"));

    const cancellation = bookingBody("BOOKING_CANCELLED");
    await deliver(cancellation);
    // Bypass the webhook guard to prove the task index holds on its own.
    const parsed = parseCalcomWebhook(JSON.parse(cancellation));
    if (!parsed.ok) throw new Error("unparseable fixture");
    await applyCalcomEvent(data, { event: parsed.event, now: NOW });

    const meeting = await meetingByUid(uid);
    const tasks = await data.tasks.findMany({
      where: (t) => and(eq(t.meetingId, meeting.id), eq(t.type, "meeting_cancelled")),
    });
    expect(tasks).toHaveLength(1);
  });
});

describe("bookings that belong to nobody", () => {
  it("records a booking for another workspace's lead as unmatched", async () => {
    const other = await seedWorkspace("meetings-other");

    try {
      const body = JSON.stringify({
        triggerEvent: "BOOKING_CREATED",
        payload: {
          uid,
          startTime: "2026-08-06T13:00:00.000Z",
          endTime: "2026-08-06T13:30:00.000Z",
          attendees: [{ email: "nobody@nowhere.test" }],
          // A valid token — for a different tenant.
          metadata: {
            ref: signLinkToken("booking", {
              workspaceId: other.workspaceId,
              leadId: other.ids.leads,
            }),
          },
        },
      });

      const parsed = parseCalcomWebhook(JSON.parse(body));
      if (!parsed.ok) throw new Error("unparseable fixture");

      const outcome = await applyCalcomEvent(data, { event: parsed.event, now: NOW });

      expect(outcome.kind).toBe("unmatched");
      if (outcome.kind !== "unmatched") return;
      // The one path a cross-workspace write could be attempted on, and where
      // it stops.
      expect(outcome.reason).toBe("ref_foreign");
    } finally {
      await dropWorkspace(other.workspaceId);
    }
  });

  it("does not invent a lead from an unknown attendee", async () => {
    const body = JSON.stringify({
      triggerEvent: "BOOKING_CREATED",
      payload: {
        uid,
        startTime: "2026-08-06T13:00:00.000Z",
        endTime: "2026-08-06T13:30:00.000Z",
        attendees: [{ email: "the-dentist@nowhere.test" }],
      },
    });

    const parsed = parseCalcomWebhook(JSON.parse(body));
    if (!parsed.ok) throw new Error("unparseable fixture");

    const outcome = await applyCalcomEvent(data, { event: parsed.event, now: NOW });
    expect(outcome.kind).toBe("unmatched");

    const meetings = (await meetingsFor(fixture.ids.leads)).filter(
      (meeting) => meeting.externalId === uid,
    );
    expect(meetings).toHaveLength(0);
  });

  it("records a cancellation for a booking it never saw", async () => {
    const outcome = await applyCalcomEvent(data, {
      event: {
        kind: "cancelled",
        trigger: "BOOKING_CANCELLED",
        uid,
        reason: null,
        ref: null,
      },
      now: NOW,
    });
    expect(outcome.kind).toBe("unknown_booking");
  });
});

describe("meeting.tick", () => {
  it("raises exactly one reminder however many times it runs", async () => {
    await deliver(bookingBody("BOOKING_CREATED"));

    // The booking starts 2026-08-06T13:00Z; stand two hours before it.
    const justBefore = new Date("2026-08-06T11:00:00.000Z");

    const first = await tickMeetings(data, justBefore);
    const second = await tickMeetings(data, justBefore);

    expect(first.remindersCreated).toBe(1);
    // The `(meetingId, type)` partial unique index from migration 0007 is what
    // makes this true — the tick runs ninety-six times a day over the same row.
    expect(second.remindersCreated).toBe(0);

    const meeting = await meetingByUid(uid);
    const reminders = await data.tasks.findMany({
      where: (t) => and(eq(t.meetingId, meeting.id), eq(t.type, "meeting_reminder")),
    });
    expect(reminders).toHaveLength(1);
    // Due at the start, not at creation — see `tick.ts`.
    expect(reminders[0]?.dueAt?.toISOString()).toBe("2026-08-06T13:00:00.000Z");
  });

  it("asks how the call went once the grace period has passed", async () => {
    await deliver(bookingBody("BOOKING_CREATED"));

    // Ends 13:30Z; the grace is two hours.
    const tooSoon = await tickMeetings(data, new Date("2026-08-06T14:30:00.000Z"));
    expect(tooSoon.outcomeTasksCreated).toBe(0);

    const later = await tickMeetings(data, new Date("2026-08-06T16:00:00.000Z"));
    expect(later.outcomeTasksCreated).toBe(1);

    // And never decides the answer itself: the meeting is still `scheduled`
    // until a person or Cal.com says otherwise.
    expect((await meetingByUid(uid)).status).toBe("scheduled");
  });

  it("nominates a meeting inside the horizon for a brief, once", async () => {
    await deliver(bookingBody("BOOKING_CREATED"));

    const dayBefore = new Date("2026-08-05T14:00:00.000Z");
    const result = await tickMeetings(data, dayBefore);

    const meeting = await meetingByUid(uid);
    expect(result.briefsNeeded).toContain(meeting.id);

    // Once a brief exists the meeting drops out of the list, so a redelivered
    // job never spends a second model call.
    await data.meetings.update(
      meeting.id,
      { brief: "Who: Sam Patel…", briefGeneratedAt: dayBefore },
      "test.brief",
    );

    const after = await tickMeetings(data, dayBefore);
    expect(after.briefsNeeded).not.toContain(meeting.id);
  });

  it("supersedes the reminder when the meeting moves", async () => {
    await deliver(bookingBody("BOOKING_CREATED"));
    await tickMeetings(data, new Date("2026-08-06T11:00:00.000Z"));

    const newUid = `${uid}_moved`;
    await deliver(
      JSON.stringify({
        triggerEvent: "BOOKING_RESCHEDULED",
        payload: {
          uid: newUid,
          rescheduleUid: uid,
          startTime: "2026-08-09T15:00:00.000Z",
          endTime: "2026-08-09T15:30:00.000Z",
          attendees: [{ email: "someone-else@personal.test" }],
        },
      }),
    );

    const meeting = await meetingByUid(newUid);
    const reminders = await data.tasks.findMany({
      where: (t) => and(eq(t.meetingId, meeting.id), eq(t.type, "meeting_reminder")),
    });

    // Completed rather than deleted: the task row is the evidence the operator
    // was reminded, and the tick raises a fresh one for the new time.
    expect(reminders[0]?.completedAt).not.toBeNull();
    // The brief written for the old slot is cleared too.
    expect(meeting.brief).toBeNull();
  });
});

describe("the booking link", () => {
  it("round-trips a lead through Cal.com's metadata", async () => {
    const lead = await data.leads.findById(fixture.ids.leads);
    if (!lead) throw new Error("fixture lead missing");

    const link = buildBookingLink({
      bookingUrl: "https://cal.com/akhil/30min",
      workspaceId: fixture.workspaceId,
      lead: {
        id: lead.id,
        firstName: lead.firstName,
        lastName: lead.lastName,
        email: lead.email,
      },
    });

    const ref = new URL(link ?? "").searchParams.get(REF_PARAM);

    const body = JSON.stringify({
      triggerEvent: "BOOKING_CREATED",
      payload: {
        uid,
        startTime: "2026-08-06T13:00:00.000Z",
        endTime: "2026-08-06T13:30:00.000Z",
        attendees: [{ email: "a-completely-different@address.test" }],
        metadata: { ref },
      },
    });

    const parsed = parseCalcomWebhook(JSON.parse(body));
    if (!parsed.ok) throw new Error("unparseable fixture");

    const outcome = await applyCalcomEvent(data, { event: parsed.event, now: NOW });
    expect(outcome.kind).toBe("applied");
    if (outcome.kind !== "applied") return;
    expect(outcome.meeting.leadId).toBe(lead.id);
  });
});

/**
 * The two queries `/meetings` is built from.
 *
 * These exist because the page crashed on every load and no test noticed:
 * `pastMeetings` interpolated a JS `Date` into a raw `sql` template, which
 * postgres.js refuses to bind. Every assertion in this file went through
 * `applyCalcomEvent` and `scopedDb`, so the whole suite passed against a screen
 * that could not open.
 *
 * The lesson is narrower than "test the page": a query the UI is the only caller
 * of is a query with no coverage. So these call the exported functions directly,
 * with a real `Date`, which is the argument that broke.
 */
describe("the meetings page queries", () => {
  it("runs with a real Date rather than throwing on an unbound parameter", async () => {
    // The regression itself. An empty workspace is enough — the failure was in
    // serialising the parameter, so it happened before any row was considered.
    await expect(pastMeetings(fixture.workspaceId, NOW)).resolves.toEqual([]);
    await expect(upcomingMeetings(fixture.workspaceId, NOW)).resolves.toEqual([]);
  });

  it("puts a live future booking in upcoming and nowhere else", async () => {
    await deliver(bookingBody("BOOKING_CREATED"));

    expect(await upcomingMeetings(fixture.workspaceId, NOW)).toHaveLength(1);
    expect(await pastMeetings(fixture.workspaceId, NOW)).toHaveLength(0);
  });

  it("moves a cancelled booking to past even though its time has not come", async () => {
    // This is the `or` branch, and the reason "past" is not simply the inverse
    // of "upcoming": a call cancelled for next Tuesday is the operator's
    // past-tense problem today.
    await deliver(bookingBody("BOOKING_CREATED"));
    await deliver(bookingBody("BOOKING_CANCELLED"));

    expect(await upcomingMeetings(fixture.workspaceId, NOW)).toHaveLength(0);
    expect(await pastMeetings(fixture.workspaceId, NOW)).toHaveLength(1);
  });

  it("puts a call whose end time has passed in past", async () => {
    await deliver(
      bookingBody("BOOKING_CREATED", {
        startTime: "2026-08-01T13:00:00.000Z",
        endTime: "2026-08-01T13:30:00.000Z",
      }),
    );

    expect(await pastMeetings(fixture.workspaceId, NOW)).toHaveLength(1);
    expect(await upcomingMeetings(fixture.workspaceId, NOW)).toHaveLength(0);
  });

  it("joins the lead and company the page renders beside each booking", async () => {
    await deliver(bookingBody("BOOKING_CREATED"));

    const [row] = await upcomingMeetings(fixture.workspaceId, NOW);
    // `MeetingsPage` reads exactly these to build its title line, and an inner
    // join that lost the lead would render "Unnamed lead" rather than fail.
    expect(row?.leadId).toBe(fixture.ids.leads);
    expect(row?.leadFirstName).not.toBeNull();
  });
});
