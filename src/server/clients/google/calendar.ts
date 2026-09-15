import { z } from "zod";

import { createHttpClient, HttpError, type HttpClient } from "../http";

/**
 * Google Calendar's events API — `PLAN.md` §8 Phase 8: "Google Calendar two-way
 * sync."
 *
 * ## Why writes here may retry, when `gmail.ts` may not
 *
 * `messages.send` has no idempotency key, so a retried send can deliver the
 * same cold email twice. Calendar events do have one: **the client may choose
 * the event id**. Every write below derives its id from the meeting's uuid, so
 * a retried insert collides with the event it already created and Google
 * answers `409`, which this client maps to success. The operation is idempotent
 * by construction rather than by a check-then-write, which is what §0 rule 7
 * asks for.
 *
 * ## The sync token is the whole of "two-way"
 *
 * Pushing events to Google is the easy half. The half that makes the calendar
 * authoritative is {@link CalendarClient.listChanged}: an incremental list from
 * a stored `syncToken`, so an event the operator dragged to a new time or
 * deleted by hand comes back as a change. Google expires these tokens (`410`),
 * which is not an error but a documented instruction to re-list in full — the
 * same shape as Gmail's `history_expired`.
 */

const API_BASE = "https://www.googleapis.com/calendar/v3";

/**
 * The scope this client needs.
 *
 * `calendar.events` rather than the full `calendar` scope: this system creates
 * and updates events and never enumerates, renames or deletes the operator's
 * calendars. Asking for the wider scope would be asking for a permission it
 * does not exercise, which is how a consent screen loses an operator's trust —
 * the same reasoning that chose `gmail.readonly` over `gmail.modify` in Phase 7.
 */
export const CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.events";

export type CalendarErrorKind =
  | "unauthorized"
  /** The grant predates Phase 8 and has no calendar scope. Needs a reconnect. */
  | "forbidden"
  /**
   * The account has never opened Google Calendar, so it has no calendar at all.
   *
   * Google answers a perfectly-scoped request with `403 notACalendarUser`:
   * "The user must be signed up for Google Calendar." Reconnecting does not
   * help — the grant is already correct — which is why this is its own kind
   * rather than a flavour of {@link CalendarErrorKind} `forbidden`. The fix is
   * for a human to open calendar.google.com once as that account, and the
   * message below is the only place the operator will be told so.
   */
  | "not_enabled"
  | "rate_limited"
  /** The stored `syncToken` is too old. Re-list in full — not a failure. */
  | "sync_token_expired"
  /** The event is already gone. Every caller here treats this as success. */
  | "not_found"
  | "rejected"
  | "unknown";

export class CalendarError extends Error {
  constructor(
    message: string,
    readonly kind: CalendarErrorKind,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "CalendarError";
  }

  /** Whether reconnecting the mailbox would fix this. */
  get needsReconnect(): boolean {
    return this.kind === "forbidden";
  }

  /**
   * Whether a human has to do something before calendar sync can work again.
   *
   * Wider than {@link needsReconnect}, because not every terminal calendar
   * fault is a grant problem — and the caller's decision ("stop retrying, put
   * this in front of the operator") is the same either way.
   */
  get needsAttention(): boolean {
    return this.kind === "forbidden" || this.kind === "not_enabled";
  }
}

/* -------------------------------------------------------------------------
 * Wire shapes
 * ---------------------------------------------------------------------- */

const eventDateTime = z.object({
  dateTime: z.string().optional(),
  /** All-day events carry `date` instead. Read, never written by this system. */
  date: z.string().optional(),
  timeZone: z.string().optional(),
});

const eventSchema = z.object({
  id: z.string().min(1),
  status: z.string().optional(),
  summary: z.string().optional(),
  htmlLink: z.string().optional(),
  updated: z.string().optional(),
  start: eventDateTime.optional(),
  end: eventDateTime.optional(),
});

const listSchema = z.object({
  items: z.array(eventSchema).default([]),
  nextPageToken: z.string().optional(),
  nextSyncToken: z.string().optional(),
});

/** One event as this system cares about it. */
export interface CalendarEvent {
  id: string;
  /** `confirmed` | `tentative` | `cancelled`. A deletion arrives as cancelled. */
  status: string | null;
  summary: string | null;
  htmlLink: string | null;
  /** When Google last modified it. Drives the loop guard in `calendar.sync`. */
  updatedAt: Date | null;
  startAt: Date | null;
  endAt: Date | null;
}

export interface CalendarChanges {
  events: CalendarEvent[];
  /** Store this and pass it back next time. Absent only mid-pagination. */
  nextSyncToken: string | null;
}

export interface CalendarEventInput {
  /** Derived from the meeting id — see {@link calendarEventId}. */
  id: string;
  summary: string;
  description?: string | undefined;
  startAt: Date;
  endAt: Date;
  /** Added as a guest so the prospect's own calendar shows it too. */
  attendeeEmail?: string | null | undefined;
}

/* -------------------------------------------------------------------------
 * Event ids
 * ---------------------------------------------------------------------- */

/**
 * A Google event id derived from a meeting id.
 *
 * Google's rule: characters `0-9a-v` (base32hex), 5–1024 long. A uuid's hex
 * digits `a-f` are already inside that alphabet, so stripping the dashes is
 * enough — no encoding, and the id stays recognisable as the meeting it belongs
 * to when someone is staring at a calendar API response wondering what wrote it.
 *
 * Prefixed so an id this system minted is distinguishable from one Google or
 * Cal.com generated. `oe` for OutreachEngine.
 */
export function calendarEventId(meetingId: string): string {
  return `oe${meetingId.replace(/-/g, "").toLowerCase()}`;
}

/* -------------------------------------------------------------------------
 * Errors
 * ---------------------------------------------------------------------- */

/** Google's error bodies: `{"error": {"code": 403, "message": "...", ...}}`. */
function detailFrom(body: string | undefined): string | null {
  if (!body) return null;
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === "object" && parsed !== null && "error" in parsed) {
      const error = (parsed as { error: unknown }).error;
      if (typeof error === "object" && error !== null && "message" in error) {
        const message = (error as { message: unknown }).message;
        if (typeof message === "string") return message;
      }
    }
  } catch {
    // Not JSON. The status still reaches the message.
  }
  return null;
}

/**
 * Google's machine-readable reason for a 4xx, e.g. `notACalendarUser`,
 * `insufficientPermissions`, `rateLimitExceeded`.
 *
 * It lives at `error.errors[0].reason` and is the only part of a 403 body that
 * separates "the grant is wrong" from "the account has no calendar" from "you
 * are going too fast" — three faults with three different remedies that share
 * one status code. The human message is matched as a fallback, because the
 * `errors` array is a legacy field Google does not promise on every endpoint.
 */
function reasonFrom(body: string | undefined): string | null {
  if (!body) return null;
  try {
    const parsed: unknown = JSON.parse(body);
    const error = (parsed as { error?: unknown }).error;
    const errors = (error as { errors?: unknown } | undefined)?.errors;
    if (Array.isArray(errors) && errors.length > 0) {
      const reason = (errors[0] as { reason?: unknown }).reason;
      if (typeof reason === "string") return reason;
    }
  } catch {
    // Not JSON. The message and status still reach the caller.
  }
  return null;
}

/** Google's 403 reasons that mean "slow down", not "you may not do this". */
const QUOTA_REASONS = new Set([
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "quotaExceeded",
  "dailyLimitExceeded",
]);

function mapError(cause: unknown, action: string): CalendarError {
  if (!(cause instanceof HttpError)) {
    return new CalendarError(`${action} failed unexpectedly.`, "unknown", { cause });
  }

  const status = cause.context.status;
  const detail = detailFrom(cause.context.body);

  if (status === 401) {
    return new CalendarError(
      "Google rejected the access token. It will be refreshed and retried.",
      "unauthorized",
      { cause },
    );
  }

  if (status === 403) {
    const reason = reasonFrom(cause.context.body);

    // Three different faults arrive as 403, and conflating them is how an
    // operator ends up reconnecting a mailbox that was never disconnected.

    if (
      reason === "notACalendarUser" ||
      (detail ?? "").toLowerCase().includes("must be signed up for google calendar")
    ) {
      return new CalendarError(
        "This Google account has never opened Google Calendar, so it has no calendar to write to. Sign in at calendar.google.com once as this account — the mailbox's permissions are already correct and do not need reconnecting.",
        "not_enabled",
        { cause },
      );
    }

    if (reason !== null && QUOTA_REASONS.has(reason)) {
      // A quota 403 is a retry, not a permission problem. Treated as
      // `forbidden` it would park the calendar as broken over a busy minute.
      return new CalendarError(
        `Google is rate-limiting calendar requests: ${detail ?? reason}. It will be retried.`,
        "rate_limited",
        { cause },
      );
    }

    return new CalendarError(
      `Google refused the calendar request: ${detail ?? "the grant may not include calendar access"}. Reconnect the mailbox if this persists.`,
      "forbidden",
      { cause },
    );
  }

  if (status === 404) {
    return new CalendarError(`${action}: the event no longer exists.`, "not_found", {
      cause,
    });
  }

  if (status === 410) {
    // On a list this means the sync token expired; on a delete it means the
    // event was already deleted. Both callers treat 410 as "start over from
    // what is actually there", so one kind serves both.
    return new CalendarError(
      "Google's sync token has expired — the calendar must be listed in full again.",
      "sync_token_expired",
      { cause },
    );
  }

  if (status === 429) {
    return new CalendarError(
      "Google is rate-limiting calendar requests. It will be retried.",
      "rate_limited",
      { cause },
    );
  }

  if (status !== undefined && status >= 400 && status < 500) {
    return new CalendarError(
      `Google rejected the calendar request: ${detail ?? cause.message}`,
      "rejected",
      { cause },
    );
  }

  return new CalendarError(`${action} failed: ${detail ?? cause.message}`, "unknown", {
    cause,
  });
}

/* -------------------------------------------------------------------------
 * Client
 * ---------------------------------------------------------------------- */

function toEvent(raw: z.infer<typeof eventSchema>): CalendarEvent {
  const at = (value: string | undefined): Date | null => {
    if (!value) return null;
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : new Date(parsed);
  };

  return {
    id: raw.id,
    status: raw.status ?? null,
    summary: raw.summary ?? null,
    htmlLink: raw.htmlLink ?? null,
    updatedAt: at(raw.updated),
    startAt: at(raw.start?.dateTime ?? raw.start?.date),
    endAt: at(raw.end?.dateTime ?? raw.end?.date),
  };
}

export interface ListChangedOptions {
  accessToken: string;
  calendarId: string;
  /** Omit for the first run, which lists from {@link ListChangedOptions.since}. */
  syncToken?: string | null | undefined;
  /** Lower bound for a full list. Ignored when a sync token is supplied. */
  since?: Date | undefined;
  /** Safety valve: stop after this many pages. */
  maxPages?: number;
}

export interface CalendarWriteOptions {
  accessToken: string;
  calendarId: string;
}

export interface CalendarClient {
  /**
   * Creates the event, or returns the existing one when this id has already
   * been written. Never throws on a duplicate.
   */
  upsertEvent(
    options: CalendarWriteOptions & { event: CalendarEventInput },
  ): Promise<CalendarEvent>;
  /** Removes the event. An event that is already gone counts as removed. */
  deleteEvent(options: CalendarWriteOptions & { eventId: string }): Promise<void>;
  listChanged(options: ListChangedOptions): Promise<CalendarChanges>;
}

export function createCalendarClient(
  options: { http?: HttpClient } = {},
): CalendarClient {
  const http =
    options.http ??
    createHttpClient({
      timeoutMs: 20_000,
      // Safe to retry, unlike a Gmail send: every write is keyed on a
      // client-supplied event id, so a repeat is a no-op rather than a
      // duplicate. See the module comment.
      retry: { attempts: 3, baseDelayMs: 500, maxDelayMs: 5_000 },
    });

  const eventsPath = (calendarId: string): string =>
    `${API_BASE}/calendars/${encodeURIComponent(calendarId)}/events`;

  function body(event: CalendarEventInput): string {
    return JSON.stringify({
      id: event.id,
      summary: event.summary,
      ...(event.description ? { description: event.description } : {}),
      start: { dateTime: event.startAt.toISOString() },
      end: { dateTime: event.endAt.toISOString() },
      ...(event.attendeeEmail ? { attendees: [{ email: event.attendeeEmail }] } : {}),
    });
  }

  async function patch(
    write: CalendarWriteOptions,
    event: CalendarEventInput,
  ): Promise<CalendarEvent> {
    const payload = await http.request({
      path: `${eventsPath(write.calendarId)}/${encodeURIComponent(event.id)}`,
      method: "PATCH",
      headers: {
        authorization: `Bearer ${write.accessToken}`,
        "content-type": "application/json",
      },
      body: body(event),
      schema: eventSchema,
    });
    return toEvent(payload);
  }

  return {
    async upsertEvent(write) {
      try {
        const payload = await http.request({
          path: eventsPath(write.calendarId),
          method: "POST",
          headers: {
            authorization: `Bearer ${write.accessToken}`,
            "content-type": "application/json",
          },
          // `sendUpdates=all` mails the guest. Cal.com has already sent its own
          // confirmation, so this is off — a prospect who books once should not
          // receive two invitations from two systems.
          query: { sendUpdates: "none" },
          body: body(write.event),
          schema: eventSchema,
        });
        return toEvent(payload);
      } catch (cause) {
        const mapped = mapError(cause, "Creating the calendar event");

        // 409: this id already exists, which means either a retry of this same
        // write or a genuine update to an existing meeting. Both want the same
        // thing — make the event match the meeting — so fall through to a patch
        // rather than reporting a conflict the caller cannot act on.
        const conflict = cause instanceof HttpError && cause.context.status === 409;
        if (!conflict) throw mapped;

        try {
          return await patch(write, write.event);
        } catch (patchCause) {
          throw mapError(patchCause, "Updating the calendar event");
        }
      }
    },

    async deleteEvent(write) {
      try {
        await http.request({
          path: `${eventsPath(write.calendarId)}/${encodeURIComponent(write.eventId)}`,
          method: "DELETE",
          headers: { authorization: `Bearer ${write.accessToken}` },
          query: { sendUpdates: "none" },
          // 204, no body. The client passes `undefined` to the schema.
          schema: z.unknown(),
        });
      } catch (cause) {
        const mapped = mapError(cause, "Deleting the calendar event");
        // Already gone is the desired end state. Reporting it as a failure
        // would dead-letter a job that has nothing left to do.
        if (mapped.kind === "not_found" || mapped.kind === "sync_token_expired") return;
        throw mapped;
      }
    },

    async listChanged(list) {
      const maxPages = list.maxPages ?? 10;
      const events: CalendarEvent[] = [];
      let pageToken: string | undefined;
      let nextSyncToken: string | null = null;

      for (let page = 0; page < maxPages; page += 1) {
        let payload: z.infer<typeof listSchema>;
        try {
          payload = await http.request({
            path: eventsPath(list.calendarId),
            headers: { authorization: `Bearer ${list.accessToken}` },
            query: {
              // Google forbids most filters alongside a sync token, so the two
              // shapes are mutually exclusive rather than merged.
              ...(list.syncToken
                ? { syncToken: list.syncToken }
                : {
                    ...(list.since ? { timeMin: list.since.toISOString() } : {}),
                    // Without this, a cancelled event is simply absent from the
                    // list and a deletion made in Google would be invisible.
                    showDeleted: "true",
                    singleEvents: "true",
                  }),
              maxResults: 250,
              ...(pageToken ? { pageToken } : {}),
            },
            schema: listSchema,
          });
        } catch (cause) {
          throw mapError(cause, "Listing calendar changes");
        }

        for (const item of payload.items) events.push(toEvent(item));

        if (payload.nextSyncToken) nextSyncToken = payload.nextSyncToken;
        if (!payload.nextPageToken) break;
        pageToken = payload.nextPageToken;
      }

      return { events, nextSyncToken };
    },
  };
}
