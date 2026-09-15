import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  CALENDAR_SCOPE,
  CalendarError,
  type CalendarClient,
} from "@/server/clients/google";
import { seal } from "@/server/crypto/aes";
import { scopedDb, type ScopedDb } from "@/server/db/scoped";
import { pullCalendarChanges, pushMeetingToCalendar } from "@/server/meetings/calendar";
import { evaluateSendChecks, type SendDecision } from "@/server/sending/checks";

import { dropWorkspace, seedWorkspace, type WorkspaceFixture } from "./fixtures";

/**
 * The invariant this file exists to defend: **a calendar failure may not stop
 * email going out.**
 *
 * It is here rather than in a unit test because the bug lived in the gap
 * between two modules that were each correct about themselves. `calendar.ts`
 * marked the mailbox degraded and explained in a comment that this was safe
 * because "sending still works"; `checks.ts` refused anything that was not
 * `healthy`. A fake repository would have reproduced whichever half the test
 * author happened to believe, so the mailbox row here is real and the same row
 * is handed to both sides.
 *
 * What actually happened: the sending account had never opened Google Calendar.
 * Google answered the first calendar write with `403 notACalendarUser`, that
 * marked the mailbox degraded, and every outbound message after it was skipped
 * `mailbox_unhealthy` — over a product the operator was not using.
 */

let fixture: WorkspaceFixture;
let data: ScopedDb;
let mailboxId: string;
let meetingId: string;

const NOW = new Date("2026-09-14T09:00:00.000Z");

/** Google's real refusal for an account that has never opened Calendar. */
function notACalendarUser(): CalendarError {
  return new CalendarError(
    "This Google account has never opened Google Calendar, so it has no calendar to write to. Sign in at calendar.google.com once as this account.",
    "not_enabled",
  );
}

/** A calendar client that refuses every call the way Google did. */
function refusingCalendar(error: () => CalendarError): CalendarClient {
  return {
    upsertEvent: () => Promise.reject(error()),
    deleteEvent: () => Promise.reject(error()),
    listChanged: () => Promise.reject(error()),
  };
}

/** The send-check verdict for the mailbox as it currently stands in the database. */
async function sendDecisionForMailbox(): Promise<SendDecision> {
  const mailbox = await data.mailboxes.findById(mailboxId);
  if (!mailbox) throw new Error("fixture: mailbox disappeared");

  return evaluateSendChecks({
    workspace: { sendingPaused: false },
    mailbox: {
      status: mailbox.status,
      timezone: "UTC",
      sendingDays: [1, 2, 3, 4, 5],
      windowStart: 0,
      windowEnd: 1_440,
    },
    lead: { email: "prospect@example.test", doNotContact: false, timezone: null },
    suppressed: false,
    autoSend: null,
    campaignWindow: null,
    now: NOW,
  });
}

beforeAll(async () => {
  fixture = await seedWorkspace("calblock");
  data = scopedDb(fixture.workspaceId, fixture.actor);
  mailboxId = fixture.ids.mailboxes;
  meetingId = fixture.ids.meetings;
});

afterAll(async () => {
  await dropWorkspace(fixture.workspaceId);
});

beforeEach(async () => {
  // A mailbox in the state the real one was in: connected, healthy, holding a
  // live access token, and a grant that *does* include the calendar scope. The
  // fault under test is not a missing permission.
  await data.mailboxes.update(
    mailboxId,
    {
      status: "healthy",
      lastError: null,
      calendarStatus: "unknown",
      calendarError: null,
      grantedScopes: `openid email https://www.googleapis.com/auth/gmail.send ${CALENDAR_SCOPE}`,
      encryptedAccessToken: seal("test-access-token", `mailbox:${mailboxId}:access`),
      encryptedRefreshToken: seal("test-refresh-token", `mailbox:${mailboxId}:refresh`),
      // Wall-clock, not `NOW`: `accessTokenFor` has no injectable clock and
      // would otherwise try to refresh against a real Google.
      tokenExpiresAt: new Date(Date.now() + 60 * 60 * 1_000),
    },
    "test.setup",
  );

  await data.meetings.update(meetingId, { status: "scheduled" }, "test.setup");
});

describe("a calendar Google will not let this account use", () => {
  it("does not stop the mailbox sending", async () => {
    const before = await sendDecisionForMailbox();
    expect(before.allowed).toBe(true);

    const outcome = await pushMeetingToCalendar(data, meetingId, {
      client: refusingCalendar(notACalendarUser),
      now: NOW,
    });

    expect(outcome).toEqual({ kind: "skipped", reason: "calendar_blocked" });

    // The whole bug, in one assertion. This used to come back `allowed: false`
    // with reason `mailbox_unhealthy`.
    const after = await sendDecisionForMailbox();
    expect(after.allowed).toBe(true);
  });

  it("records the fault against the calendar, not against the mailbox", async () => {
    await pushMeetingToCalendar(data, meetingId, {
      client: refusingCalendar(notACalendarUser),
      now: NOW,
    });

    const mailbox = await data.mailboxes.findById(mailboxId);

    expect(mailbox?.status).toBe("healthy");
    expect(mailbox?.lastError).toBeNull();
    expect(mailbox?.calendarStatus).toBe("blocked");
    // And it names the thing that actually fixes it.
    expect(mailbox?.calendarError).toContain("calendar.google.com");
  });

  it("is skipped rather than thrown, so it cannot dead-letter on repeat", async () => {
    // Terminal until a human acts. Five retries would produce five identical
    // 403s and a dead-lettered job saying nothing the settings screen does not.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const outcome = await pushMeetingToCalendar(data, meetingId, {
        client: refusingCalendar(notACalendarUser),
        now: NOW,
      });
      expect(outcome.kind).toBe("skipped");
    }
  });

  it("blocks the calendar on the pull side too, and still leaves status alone", async () => {
    const result = await pullCalendarChanges(data, mailboxId, {
      client: refusingCalendar(notACalendarUser),
      now: NOW,
    });

    expect(result.examined).toBe(0);

    const mailbox = await data.mailboxes.findById(mailboxId);
    expect(mailbox?.status).toBe("healthy");
    expect(mailbox?.calendarStatus).toBe("blocked");
  });
});

describe("a missing calendar scope", () => {
  const forbidden = (): CalendarError =>
    new CalendarError(
      "Google refused the calendar request: Request had insufficient authentication scopes. Reconnect the mailbox if this persists.",
      "forbidden",
    );

  it("asks for a reconnect without stopping outreach", async () => {
    await pushMeetingToCalendar(data, meetingId, {
      client: refusingCalendar(forbidden),
      now: NOW,
    });

    const mailbox = await data.mailboxes.findById(mailboxId);
    expect(mailbox?.calendarStatus).toBe("blocked");
    expect(mailbox?.status).toBe("healthy");
    expect((await sendDecisionForMailbox()).allowed).toBe(true);
  });
});

describe("recovery", () => {
  it("clears itself once a calendar write succeeds", async () => {
    await pushMeetingToCalendar(data, meetingId, {
      client: refusingCalendar(notACalendarUser),
      now: NOW,
    });
    expect((await data.mailboxes.findById(mailboxId))?.calendarStatus).toBe("blocked");

    // The operator opens calendar.google.com. The next push works.
    const working: CalendarClient = {
      upsertEvent: ({ event }) =>
        Promise.resolve({
          id: event.id,
          status: "confirmed",
          summary: event.summary,
          htmlLink: null,
          updatedAt: NOW,
          startAt: event.startAt,
          endAt: event.endAt,
        }),
      deleteEvent: () => Promise.resolve(),
      listChanged: () => Promise.resolve({ events: [], nextSyncToken: "token" }),
    };

    const outcome = await pushMeetingToCalendar(data, meetingId, {
      client: working,
      now: NOW,
    });

    expect(outcome.kind).toBe("written");

    const mailbox = await data.mailboxes.findById(mailboxId);
    expect(mailbox?.calendarStatus).toBe("healthy");
    // Nobody had to remember to dismiss the warning.
    expect(mailbox?.calendarError).toBeNull();
  });
});

/**
 * A Gmail token failure is the one thing that *should* stop sending, and
 * separating the two columns must not have weakened it.
 */
describe("the check that must still bite", () => {
  it("refuses to send from a mailbox whose Gmail credentials are in doubt", async () => {
    await data.mailboxes.update(
      mailboxId,
      { status: "degraded", lastError: "Could not refresh the Gmail token." },
      "test.setup",
    );

    const decision = await sendDecisionForMailbox();

    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.reason).toBe("mailbox_unhealthy");
  });
});
