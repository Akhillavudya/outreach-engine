import { isoWeekday, minutesOfDay, zonedParts, zonedTimeToInstant } from "./zone";

/**
 * The sending window — `PLAN.md` §3.3:
 *
 * "Sending window per campaign: weekdays and hours in the *lead's* timezone
 * where known, falling back to the mailbox timezone."
 *
 * The emphasis on the lead's zone is the point: a cold email that arrives at
 * 04:00 local reads as automation no matter how well it is written, and by the
 * time the prospect opens their inbox at 09:00 it is buried under everything
 * that arrived since. Sending inside the recipient's working hours is worth
 * more to reply rate than most of what the prompt does.
 */

export interface SendingWindow {
  /** IANA zone the hours are evaluated in. */
  timezone: string;
  /** ISO weekdays, 1 = Monday. */
  sendingDays: readonly number[];
  /** Minutes from local midnight. */
  windowStart: number;
  windowEnd: number;
}

/**
 * Resolves whose clock the window runs on — §3.3's "lead's timezone where
 * known, falling back to the mailbox timezone".
 */
export function resolveTimezone(
  leadTimezone: string | null | undefined,
  mailboxTimezone: string,
): string {
  return leadTimezone?.trim() ? leadTimezone.trim() : mailboxTimezone;
}

/** Whether the window is coherent. An incoherent one is treated as closed. */
export function isWindowUsable(window: SendingWindow): boolean {
  return (
    window.sendingDays.length > 0 &&
    Number.isFinite(window.windowStart) &&
    Number.isFinite(window.windowEnd) &&
    window.windowStart >= 0 &&
    window.windowEnd <= 24 * 60 &&
    window.windowStart < window.windowEnd
  );
}

/**
 * Whether `now` falls inside the window.
 *
 * A window that does not satisfy {@link isWindowUsable} — no sending days, or
 * an end at or before the start — is closed. Failing closed is deliberate:
 * every other reading of a malformed window means sending at a time nobody
 * chose, and a skipped message with `outside_window` is visible in the UI,
 * whereas a 3am send is only visible to the recipient.
 *
 * The settings form validates the same predicate, so a closed-because-malformed
 * window should never reach production; this is the backstop.
 */
export function isWithinWindow(window: SendingWindow, now: Date): boolean {
  if (!isWindowUsable(window)) return false;

  if (!window.sendingDays.includes(isoWeekday(now, window.timezone))) return false;

  const minutes = minutesOfDay(now, window.timezone);
  return minutes >= window.windowStart && minutes < window.windowEnd;
}

/** Days to look ahead before giving up. Covers any weekly sending pattern. */
const SEARCH_HORIZON_DAYS = 8;

/**
 * The next instant the window is open, at or after `now`.
 *
 * Used to reschedule rather than drop: a message that misses Friday's window
 * gets Monday morning, not a `skipped` row that the operator has to notice.
 *
 * @returns `null` when the window can never open — no sending days, or a
 *   malformed range. The caller skips with `outside_window` rather than
 *   scheduling a job that would never run.
 */
export function nextWindowOpening(window: SendingWindow, now: Date): Date | null {
  if (!isWindowUsable(window)) return null;
  if (isWithinWindow(window, now)) return now;

  const today = zonedParts(now, window.timezone);
  const minutes = minutesOfDay(now, window.timezone);

  for (let offset = 0; offset < SEARCH_HORIZON_DAYS; offset += 1) {
    // Stepped as a UTC calendar date and re-resolved through the zone, so a
    // DST transition inside the horizon shifts the instant rather than the day.
    const candidateDate = new Date(
      Date.UTC(today.year, today.month - 1, today.day + offset),
    );
    const parts = {
      year: candidateDate.getUTCFullYear(),
      month: candidateDate.getUTCMonth() + 1,
      day: candidateDate.getUTCDate(),
    };

    const opening = zonedTimeToInstant(window.timezone, {
      ...parts,
      minutes: window.windowStart,
    });

    // The weekday has to be read back from the resolved instant: stepping the
    // date arithmetically says nothing about which day it lands on locally.
    if (!window.sendingDays.includes(isoWeekday(opening, window.timezone))) continue;
    // Today only counts if its window has not already closed.
    if (offset === 0 && minutes >= window.windowEnd) continue;

    if (opening.getTime() >= now.getTime()) return opening;
    // Mid-window on an eligible day: `now` is already inside it, which
    // `isWithinWindow` above would have caught — so this is the tail of a day
    // whose window opened earlier. Fall through to the next day.
  }

  return null;
}
