/**
 * Wall-clock arithmetic in a named IANA zone.
 *
 * §3.3 makes three separate rules depend on local time rather than UTC:
 *
 *  - the sending window is "weekdays and hours in the *lead's* timezone where
 *    known, falling back to the mailbox timezone";
 *  - the warm-up ramp counts *days*, and a day is a calendar day where the
 *    mailbox lives;
 *  - `dailySendCounters.date` is documented as "calendar date in the mailbox's
 *    timezone, not UTC".
 *
 * Get this wrong and a 09:00–17:00 window in `Asia/Kolkata` sends at 03:30
 * local, which is the single most obvious tell that a message came from a
 * machine.
 *
 * Implemented on `Intl.DateTimeFormat` rather than a date library: Node ships a
 * full ICU database, the zone rules are therefore already correct and already
 * updated with the runtime, and the whole surface needed here is four
 * functions.
 */

/** Parts of an instant as seen in a zone. `weekday` is ISO: 1 = Monday. */
export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number;
}

const ISO_WEEKDAY: Record<string, number> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
};

const formatters = new Map<string, Intl.DateTimeFormat>();

/**
 * Formatters are expensive to construct and are pure for a given zone, so they
 * are cached. The set of zones in play is one per mailbox plus one per lead
 * country — small and bounded.
 */
function formatter(timeZone: string): Intl.DateTimeFormat {
  const cached = formatters.get(timeZone);
  if (cached) return cached;

  const created = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "short",
  });
  formatters.set(timeZone, created);
  return created;
}

/**
 * Whether a string names a zone this runtime knows.
 *
 * Used to validate operator input before it is stored: an unknown zone would
 * otherwise throw deep inside a send job, where the failure reads as "sending
 * is broken" rather than "that is not a timezone".
 */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

export function zonedParts(instant: Date, timeZone: string): ZonedParts {
  const parts = formatter(timeZone).formatToParts(instant);
  const read = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "";

  return {
    year: Number(read("year")),
    month: Number(read("month")),
    day: Number(read("day")),
    // ICU renders midnight as hour 24 in some locales under h23; normalise it.
    hour: Number(read("hour")) % 24,
    minute: Number(read("minute")),
    second: Number(read("second")),
    weekday: ISO_WEEKDAY[read("weekday")] ?? 1,
  };
}

/** `YYYY-MM-DD` as seen in the zone — the key `dailySendCounters.date` uses. */
export function localDate(instant: Date, timeZone: string): string {
  const { year, month, day } = zonedParts(instant, timeZone);
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Minutes since local midnight — the unit `windowStart` / `windowEnd` use. */
export function minutesOfDay(instant: Date, timeZone: string): number {
  const { hour, minute } = zonedParts(instant, timeZone);
  return hour * 60 + minute;
}

/** ISO weekday in the zone. 1 = Monday, matching `mailboxes.sendingDays`. */
export function isoWeekday(instant: Date, timeZone: string): number {
  return zonedParts(instant, timeZone).weekday;
}

/** The zone's offset from UTC at `instant`, in milliseconds. */
function offsetMs(instant: Date, timeZone: string): number {
  const { year, month, day, hour, minute, second } = zonedParts(instant, timeZone);
  const asUtc = Date.UTC(
    year,
    month - 1,
    day,
    hour,
    minute,
    second,
    instant.getMilliseconds(),
  );
  return asUtc - instant.getTime();
}

/**
 * The instant at which a given wall-clock time occurs in a zone.
 *
 * The offset depends on the instant, and the instant is what is being solved
 * for, so this guesses once and corrects — the standard fixed-point step. Two
 * iterations are enough for every real zone: the first lands within an hour of
 * the answer, which is inside the same offset except across a DST transition,
 * and the second resolves that.
 *
 * On a spring-forward gap the requested wall time does not exist; the result
 * lands just after the transition, which is the useful answer for "when does
 * the window open".
 */
export function zonedTimeToInstant(
  timeZone: string,
  parts: { year: number; month: number; day: number; minutes: number },
): Date {
  const wallClock = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    Math.floor(parts.minutes / 60),
    parts.minutes % 60,
  );

  let instant = new Date(wallClock - offsetMs(new Date(wallClock), timeZone));
  instant = new Date(wallClock - offsetMs(instant, timeZone));
  return instant;
}

/** Calendar days from `from` to `to`, counted in the zone. Never negative. */
export function daysBetween(from: Date, to: Date, timeZone: string): number {
  const a = zonedParts(from, timeZone);
  const b = zonedParts(to, timeZone);

  // Compared as UTC midnights of the two local dates, so the difference is
  // whole days regardless of any DST transition in between.
  const days = Math.round(
    (Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) /
      86_400_000,
  );
  return Math.max(0, days);
}
