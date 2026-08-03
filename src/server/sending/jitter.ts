/**
 * The pause between two sends from the same mailbox — `PLAN.md` §3.3:
 *
 * "Randomised jitter of 45–240 seconds between sends from the same mailbox.
 * Never a fixed interval."
 *
 * "Never a fixed interval" is the whole rule. A mailbox that emits a message
 * every 90 seconds to the second is describing itself as a program; the
 * variance is what makes the pattern uninteresting. The range also caps
 * throughput at roughly 15–80 messages an hour, which is far below anything a
 * receiving filter would look at twice, and comfortably above the 50/day the
 * default cap allows.
 */

export const JITTER_MIN_MS = 45_000;
export const JITTER_MAX_MS = 240_000;

/**
 * A delay in `[45s, 240s]`.
 *
 * Uniform rather than normal: a bell curve concentrated at 142 seconds is a
 * fixed interval with noise, which is the thing being avoided.
 *
 * @param random Injected in tests. Must return `[0, 1)`.
 */
export function jitterMs(random: () => number = Math.random): number {
  const span = JITTER_MAX_MS - JITTER_MIN_MS;
  return JITTER_MIN_MS + Math.floor(random() * (span + 1));
}

/** The instant the next send from this mailbox may happen. */
export function nextSendAt(after: Date, random?: () => number): Date {
  return new Date(after.getTime() + jitterMs(random));
}
