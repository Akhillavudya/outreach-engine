import { serverEnv } from "@/env";

import { createDnsVerifier } from "./dns";
import { createHunterVerifier } from "./hunter";
import type { EmailVerifier } from "./types";

/**
 * The installed email verifiers, and which one an import gets by default.
 *
 * There are two, and the difference between them is money:
 *
 *   `dns`     free, unlimited, and can only prove an address *cannot* receive
 *             mail. Never returns `catch_all`. See `dns.ts`.
 *   `hunter`  one credit per address, and answers `catch_all`, `webmail` and a
 *             real mailbox check. See `hunter.ts`.
 *
 * **The default is `dns`, deliberately.** Selecting Hunter automatically
 * whenever `HUNTER_API_KEY` happens to be set would mean that configuring the
 * *lead source* silently changed what every CSV import costs — a 500-row file
 * would spend 500 verification credits, which on Hunter's free plan is ten
 * times the monthly allowance, discovered only when the run failed halfway.
 * Opting in is one environment variable; opting out of a surprise is not
 * possible after the fact.
 */

export type VerifierId = "dns" | "hunter";

export function createVerifier(id: VerifierId): EmailVerifier {
  return id === "hunter" ? createHunterVerifier() : createDnsVerifier();
}

/**
 * The verifier an import uses when the caller does not name one.
 *
 * Reads `EMAIL_VERIFIER`, which `src/env.ts` refuses to set to `hunter`
 * without a key — so this cannot return a verifier that is guaranteed to fail.
 */
export function defaultVerifier(): EmailVerifier {
  return createVerifier(serverEnv().EMAIL_VERIFIER);
}
