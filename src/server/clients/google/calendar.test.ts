import { describe, expect, it } from "vitest";

import { HttpError, type HttpClient, type RequestOptions } from "../http";
import { CalendarError, createCalendarClient } from "./calendar";

/**
 * How a calendar 403 is classified — which turns out to be a question about
 * whether email goes out.
 *
 * Google answers three unrelated faults with the same status: a grant with no
 * calendar scope, an account that has never opened Google Calendar, and a
 * project going too fast. They were all mapped to `forbidden`, `forbidden` set
 * `needsReconnect`, and `needsReconnect` marked the mailbox degraded — which
 * `evaluateSendChecks` reads as "do not send". A prospect's email stopped
 * because an unrelated Google product had never been opened.
 *
 * `kind` is now the thing the caller branches on, so these tests are the line
 * between "calendar sync is off" and "all outreach is off".
 */

function failWith(status: number, body?: string): HttpClient {
  return {
    async request<T>(_options: RequestOptions<T>): Promise<T> {
      throw new HttpError(`failed with ${status}`, status >= 500 ? "server" : "client", {
        url: "https://www.googleapis.com/calendar/v3/calendars/primary/events",
        status,
        attempts: 1,
        ...(body === undefined ? {} : { body }),
      });
    },
  };
}

const event = {
  id: "oe0191f0",
  summary: "Call with a prospect",
  startAt: new Date("2026-09-15T10:00:00Z"),
  endAt: new Date("2026-09-15T10:30:00Z"),
};

async function pushExpectingFailure(http: HttpClient): Promise<CalendarError> {
  try {
    await createCalendarClient({ http }).upsertEvent({
      accessToken: "token",
      calendarId: "primary",
      event,
    });
  } catch (cause) {
    if (cause instanceof CalendarError) return cause;
    throw cause;
  }
  throw new Error("expected the write to fail");
}

/** Google's real 403 body for an account that has never opened Calendar. */
const NOT_A_CALENDAR_USER = JSON.stringify({
  error: {
    code: 403,
    message: "The user must be signed up for Google Calendar.",
    errors: [{ domain: "calendar", reason: "notACalendarUser" }],
  },
});

describe("calendar 403 classification", () => {
  it("separates an account with no calendar from a bad grant", async () => {
    const error = await pushExpectingFailure(failWith(403, NOT_A_CALENDAR_USER));

    expect(error.kind).toBe("not_enabled");
    // Reconnecting is the wrong advice here and giving it wastes the operator's
    // afternoon: the grant is already correct.
    expect(error.needsReconnect).toBe(false);
    expect(error.needsAttention).toBe(true);
    expect(error.message).toContain("calendar.google.com");
    expect(error.message).toContain("do not need reconnecting");
  });

  it("recognises the message alone when Google omits the errors array", async () => {
    const body = JSON.stringify({
      error: { code: 403, message: "The user must be signed up for Google Calendar." },
    });

    expect((await pushExpectingFailure(failWith(403, body))).kind).toBe("not_enabled");
  });

  it("treats a missing calendar scope as a reconnect", async () => {
    const body = JSON.stringify({
      error: {
        code: 403,
        message: "Request had insufficient authentication scopes.",
        errors: [{ reason: "insufficientPermissions" }],
      },
    });
    const error = await pushExpectingFailure(failWith(403, body));

    expect(error.kind).toBe("forbidden");
    expect(error.needsReconnect).toBe(true);
  });

  it("treats a quota 403 as retryable rather than as a broken calendar", async () => {
    const body = JSON.stringify({
      error: {
        code: 403,
        message: "Rate Limit Exceeded",
        errors: [{ reason: "rateLimitExceeded" }],
      },
    });
    const error = await pushExpectingFailure(failWith(403, body));

    // Parked as `forbidden`, a busy minute would have marked the calendar
    // permanently broken and put a reconnect prompt in front of the operator.
    expect(error.kind).toBe("rate_limited");
    expect(error.needsAttention).toBe(false);
  });

  it("still maps an unexplained 403 to forbidden", async () => {
    const error = await pushExpectingFailure(failWith(403, "not json at all"));
    expect(error.kind).toBe("forbidden");
  });
});
