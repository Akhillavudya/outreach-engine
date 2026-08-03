import { daysBetween } from "./zone";

/**
 * The warm-up ramp — `PLAN.md` §3.3:
 *
 * "Warm-up ramp: day 1 = 10 sends, +5/day, until the configured cap. Stored as
 * a function of `mailbox.warmupStartedAt` so it cannot be bypassed by editing
 * one field."
 *
 * That last clause is the design. There is no `currentWarmupLimit` column to
 * raise, no "skip warm-up" toggle. The only input is the timestamp the mailbox
 * was connected, so the ramp can be *restarted* — which is the honest operation
 * — but not skipped, and an operator who is impatient on Tuesday cannot undo
 * the reason the limit exists.
 *
 * Why it exists: a domain that has never sent bulk mail and suddenly emits 50
 * messages a day looks exactly like a compromised account to a receiving spam
 * filter. The ramp is what makes the first fortnight boring.
 */

/** §3.3: day 1 = 10 sends. */
export const WARMUP_DAY_ONE = 10;
/** §3.3: +5/day. */
export const WARMUP_DAILY_INCREMENT = 5;

export interface WarmupInput {
  /** When the ramp began. `null` means the operator declared it established. */
  warmupStartedAt: Date | null;
  /** `mailboxes.dailyCap` — the ceiling the ramp climbs towards. */
  dailyCap: number;
  timezone: string;
}

export interface WarmupState {
  /** How many sends are permitted today. Never above `dailyCap`. */
  limit: number;
  /** 1 on the first day. `null` when the mailbox is not warming up. */
  day: number | null;
  /** Whether the ramp has reached `dailyCap` and no longer constrains sending. */
  complete: boolean;
}

/**
 * Today's send limit for a mailbox.
 *
 * @param now The instant to evaluate at. Passed in rather than read from the
 *   clock so the behaviour is testable and so one job tick uses one time.
 *
 * A `null` `warmupStartedAt` returns the full cap. That is not an oversight: it
 * is how the operator says "this mailbox has sent normal mail for years, it does
 * not need warming". Connecting a mailbox sets the timestamp, so the value is
 * only ever null because someone cleared it deliberately — and clearing it is an
 * audited mutation like any other.
 */
export function warmupState(input: WarmupInput, now: Date): WarmupState {
  const cap = Math.max(0, Math.floor(input.dailyCap));

  if (!input.warmupStartedAt) {
    return { limit: cap, day: null, complete: true };
  }

  // Counted in calendar days in the mailbox's own zone, so "day 2" starts at
  // local midnight rather than 24 hours after the connect click.
  const day = daysBetween(input.warmupStartedAt, now, input.timezone) + 1;
  const ramp = WARMUP_DAY_ONE + WARMUP_DAILY_INCREMENT * (day - 1);
  const limit = Math.min(cap, ramp);

  return { limit, day, complete: ramp >= cap };
}

/** The day the ramp reaches `dailyCap`, for the settings screen. */
export function warmupDaysRemaining(input: WarmupInput, now: Date): number {
  const state = warmupState(input, now);
  if (state.complete || state.day === null) return 0;

  const cap = Math.max(0, Math.floor(input.dailyCap));
  const daysToCap = Math.ceil((cap - WARMUP_DAY_ONE) / WARMUP_DAILY_INCREMENT) + 1;
  return Math.max(0, daysToCap - state.day);
}
