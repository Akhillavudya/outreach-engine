import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import { z } from "zod";

/**
 * Cal.com's webhook, read — `PLAN.md` §5 `webhook.calcom` and §8 Phase 8:
 * "Cal.com webhook receiver with signature verification and `webhookEvents`
 * idempotency."
 *
 * Everything here is a pure function of bytes. There is no I/O, no database and
 * no environment access, which is deliberate: this is the module that decides
 * whether a request from the open internet is genuine and what it means, and
 * that decision should be provable by a unit test with a fixed string rather
 * than reproducible only against a live account.
 *
 * ## Parsing is strict per trigger, and permissive about the rest
 *
 * Cal.com adds fields and triggers without warning. So each trigger declares
 * only the fields this system actually uses and lets the rest through
 * unvalidated (the raw payload is stored on `webhookEvents.payload` anyway, so
 * nothing is lost). A trigger we do not handle parses to `ignored` and is
 * recorded as processed — **not** as an error. A 500 would make Cal.com retry
 * a `FORM_SUBMITTED` event every few minutes forever.
 */

/* -------------------------------------------------------------------------
 * Signature
 * ---------------------------------------------------------------------- */

/** The header Cal.com signs with. Lowercase — `Headers.get` is case-insensitive. */
export const CALCOM_SIGNATURE_HEADER = "x-cal-signature-256";

/**
 * Whether this body was signed with this secret.
 *
 * The HMAC is over the **exact bytes received**. Anything that parses the JSON
 * and re-serialises it before getting here will produce a different digest for
 * a genuine request — which is why the route handler reads `request.text()`
 * first and passes the string through untouched.
 *
 * Never throws. A missing header, a header that is not hex, and a forged digest
 * are all ordinary traffic on a public endpoint.
 */
export function verifyCalcomSignature(
  rawBody: string,
  header: string | null,
  secret: string,
): boolean {
  if (!header) return false;

  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest();
  const provided = Buffer.from(header.trim(), "hex");

  // `timingSafeEqual` throws on a length mismatch, and a forged signature of
  // the wrong length is precisely what would arrive.
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

/* -------------------------------------------------------------------------
 * Idempotency key
 * ---------------------------------------------------------------------- */

/**
 * The value stored in `webhookEvents.externalId` — §4's replay guard.
 *
 * Cal.com sends **no per-delivery id**, in a header or otherwise, so there is
 * nothing to store directly and the key has to be derived. It is
 * `${trigger}:${uid}:${sha256(rawBody)}`:
 *
 *  - A genuine retry replays identical bytes, so it collides and is dropped by
 *    the unique index. That is what makes §8 Phase 8's "a replayed webhook
 *    creates exactly one meeting" true.
 *  - A different lifecycle event for the same booking — created, then
 *    cancelled — differs in both the trigger and the body, so it does not
 *    collide and is processed.
 *
 * The trigger and uid are kept in the clear in front of the hash so the row is
 * legible when someone is looking at the table trying to work out what
 * happened. See `docs/DECISIONS.md` D39.
 */
export function calcomEventKey(
  triggerEvent: string,
  uid: string,
  rawBody: string,
): string {
  const digest = createHash("sha256").update(rawBody, "utf8").digest("hex");
  return `${triggerEvent}:${uid}:${digest}`;
}

/* -------------------------------------------------------------------------
 * Payload shapes
 * ---------------------------------------------------------------------- */

/** ISO 8601 from Cal.com. Rejected rather than coerced if it is not a date. */
const isoDate = z
  .string()
  .min(1)
  .refine((value) => !Number.isNaN(Date.parse(value)), "not an ISO timestamp")
  .transform((value) => new Date(value));

const attendee = z.object({
  email: z.string().min(1).optional(),
  name: z.string().optional(),
  timeZone: z.string().optional(),
  noShow: z.boolean().optional(),
});

/**
 * `metadata` is operator-controlled at Cal.com and arrives as whatever they put
 * there. Only `ref` is read, and only when it is a string.
 */
const metadata = z.looseObject({ ref: z.string().optional() }).optional();

const bookingPayload = z.looseObject({
  uid: z.string().min(1),
  title: z.string().optional(),
  startTime: isoDate,
  endTime: isoDate,
  attendees: z.array(attendee).default([]),
  metadata,
  /** Present on a reschedule: the uid of the booking being replaced. */
  rescheduleUid: z.string().nullish(),
  cancellationReason: z.string().nullish(),
});

/**
 * The no-show trigger carries a different shape from the booking ones — the
 * booking is named `bookingUid`, and there are no times.
 */
const noShowPayload = z.looseObject({
  bookingUid: z.string().min(1).optional(),
  uid: z.string().min(1).optional(),
  attendees: z.array(attendee).default([]),
  message: z.string().optional(),
});

const endedPayload = z.looseObject({
  uid: z.string().min(1),
  endTime: isoDate.optional(),
});

const envelope = z.looseObject({
  triggerEvent: z.string().min(1),
  createdAt: z.string().optional(),
  payload: z.unknown(),
});

/* -------------------------------------------------------------------------
 * The parsed result
 * ---------------------------------------------------------------------- */

/** What a webhook means to this system, once read. */
export type CalcomEvent =
  | {
      kind: "booked" | "rescheduled";
      trigger: string;
      uid: string;
      /** The uid this booking replaces, on a reschedule. */
      previousUid: string | null;
      title: string | null;
      startAt: Date;
      endAt: Date;
      attendeeEmail: string | null;
      /** The signed lead reference from `metadata[ref]`, if the link carried one. */
      ref: string | null;
    }
  | {
      kind: "cancelled";
      trigger: string;
      uid: string;
      reason: string | null;
      ref: string | null;
    }
  | { kind: "no_show"; trigger: string; uid: string }
  | { kind: "ended"; trigger: string; uid: string }
  /** A trigger this system does not act on. Recorded, not retried. */
  | { kind: "ignored"; trigger: string; uid: string };

export type CalcomParseResult =
  { ok: true; event: CalcomEvent } | { ok: false; message: string };

/** The first attendee address Cal.com gave us, lowercased. */
function firstEmail(attendees: z.infer<typeof attendee>[]): string | null {
  for (const person of attendees) {
    const email = person.email?.trim().toLowerCase();
    if (email) return email;
  }
  return null;
}

/**
 * Reads one webhook body.
 *
 * @param body Already-parsed JSON. The route parses once and passes the value
 *   here *and* stores it on `webhookEvents.payload`; the signature was checked
 *   against the raw string before either happened.
 */
export function parseCalcomWebhook(body: unknown): CalcomParseResult {
  const outer = envelope.safeParse(body);
  if (!outer.success) {
    return { ok: false, message: "Not a Cal.com webhook envelope." };
  }

  const trigger = outer.data.triggerEvent;

  switch (trigger) {
    case "BOOKING_CREATED":
    case "BOOKING_REQUESTED":
    case "BOOKING_RESCHEDULED": {
      const parsed = bookingPayload.safeParse(outer.data.payload);
      if (!parsed.success) {
        return {
          ok: false,
          message: `${trigger}: ${parsed.error.issues[0]?.message ?? "unreadable payload"}`,
        };
      }
      const p = parsed.data;
      return {
        ok: true,
        event: {
          kind: trigger === "BOOKING_RESCHEDULED" ? "rescheduled" : "booked",
          trigger,
          uid: p.uid,
          previousUid: p.rescheduleUid ?? null,
          title: p.title?.trim() || null,
          startAt: p.startTime,
          endAt: p.endTime,
          attendeeEmail: firstEmail(p.attendees),
          ref: p.metadata?.ref ?? null,
        },
      };
    }

    case "BOOKING_CANCELLED":
    case "BOOKING_REJECTED": {
      const parsed = bookingPayload.safeParse(outer.data.payload);
      if (!parsed.success) {
        return {
          ok: false,
          message: `${trigger}: ${parsed.error.issues[0]?.message ?? "unreadable payload"}`,
        };
      }
      const p = parsed.data;
      return {
        ok: true,
        event: {
          kind: "cancelled",
          trigger,
          uid: p.uid,
          reason: p.cancellationReason?.trim() || null,
          ref: p.metadata?.ref ?? null,
        },
      };
    }

    case "BOOKING_NO_SHOW_UPDATED": {
      const parsed = noShowPayload.safeParse(outer.data.payload);
      const uid = parsed.success
        ? (parsed.data.bookingUid ?? parsed.data.uid)
        : undefined;
      if (!parsed.success || !uid) {
        return { ok: false, message: `${trigger}: no booking uid in payload` };
      }
      // Cal.com also fires this to *clear* a no-show flag. Only a payload where
      // an attendee is actually marked absent moves the meeting; the rest is
      // recorded and ignored, because un-marking is the operator correcting
      // themselves and the app has its own control for that.
      const absent = parsed.data.attendees.some((person) => person.noShow === true);
      return {
        ok: true,
        event: absent
          ? { kind: "no_show", trigger, uid }
          : { kind: "ignored", trigger, uid },
      };
    }

    case "MEETING_ENDED": {
      const parsed = endedPayload.safeParse(outer.data.payload);
      if (!parsed.success) {
        return { ok: false, message: `${trigger}: no booking uid in payload` };
      }
      return { ok: true, event: { kind: "ended", trigger, uid: parsed.data.uid } };
    }

    default: {
      // Unknown trigger. Read the uid if there happens to be one so the stored
      // row is still traceable to a booking, then ignore it.
      const loose = z
        .looseObject({ uid: z.string().optional() })
        .safeParse(outer.data.payload);
      return {
        ok: true,
        event: {
          kind: "ignored",
          trigger,
          uid: loose.success ? (loose.data.uid ?? "") : "",
        },
      };
    }
  }
}
