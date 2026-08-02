import type { EmailStatus, SourceAvailability } from "../sources/types";

/**
 * Email verification, behind an interface — `PLAN.md` §8 Phase 2: "Email
 * verification adapter interface with one implementation."
 *
 * Same reasoning as §3.1's `LeadSource`: the useful commercial verifiers
 * (ZeroBounce, NeverBounce, Hunter) all cost money per address and all answer
 * the same question. Nothing above this interface should know which one is
 * installed, so swapping to a paid one later is a registry entry rather than a
 * change to the import pipeline.
 *
 * Why verification is worth doing at all: a hard bounce is the single fastest
 * way to damage a sending domain's reputation, and §3.2 responds to one by
 * suppressing the address and stopping every enrolment for it. Catching a dead
 * address before it is ever enrolled is cheaper than catching it afterwards.
 */

export interface VerificationResult {
  status: EmailStatus;
  /** Why, in words the operator can act on. Shown in the lead detail view. */
  reason: string;
  /** Which adapter decided, recorded so a re-verification can be compared. */
  provider: string;
  checkedAt: Date;
}

export interface EmailVerifier {
  readonly id: string;
  readonly name: string;
  availability(): SourceAvailability;
  /**
   * Verifies one address.
   *
   * Must never throw for an address it simply cannot judge — an unreachable
   * DNS resolver or an exhausted provider quota returns `unverified`, so a
   * verification outage degrades the *confidence* of an import rather than
   * failing it. Only programmer error should surface as an exception.
   */
  verify(email: string, signal?: AbortSignal): Promise<VerificationResult>;
}

/** The neutral answer: checked nothing, claim nothing. */
export function unverified(provider: string, reason: string): VerificationResult {
  return { status: "unverified", reason, provider, checkedAt: new Date() };
}
