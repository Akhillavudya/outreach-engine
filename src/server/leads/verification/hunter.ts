import {
  createHunterClient,
  type HunterClient,
  type HunterVerification,
} from "@/server/clients/hunter";
import { serverEnv } from "@/env";

import { normaliseEmail } from "../normalise";
import type { EmailStatus, SourceAvailability } from "../sources/types";
import { unverified, type EmailVerifier, type VerificationResult } from "./types";

/**
 * Verification through Hunter — the paid implementation of
 * {@link EmailVerifier}, and the one that can answer questions the DNS
 * verifier cannot.
 *
 * `verification/dns.ts` is explicit about its ceiling: it proves an address
 * *cannot* receive mail, never that it can, and it deliberately never returns
 * `catch_all` because detecting that needs an SMTP probe from an IP that can
 * afford to be blocklisted. Hunter has that infrastructure, which is most of
 * what the money buys. So this adapter reaches verdicts the free one leaves at
 * `valid`:
 *
 * | Hunter `status` | Here        | Why                                                         |
 * | --------------- | ----------- | ----------------------------------------------------------- |
 * | `valid`         | `valid`     | The mailbox answered. The strongest claim anything here makes. |
 * | `invalid`       | `invalid`   | The mailbox was refused. Would hard-bounce.                  |
 * | `accept_all`    | `catch_all` | The server accepts everything, so nothing was proven.        |
 * | `disposable`    | `invalid`   | A throwaway inbox. §3.3: never worth a send.                 |
 * | `webmail`       | `risky`     | Real, but a personal Gmail — a poor B2B target.              |
 * | `unknown`       | `unverified`| Hunter could not decide. Neither can we.                     |
 *
 * `block` is Hunter's flag for a server that refuses their probe outright. It
 * is mapped to `risky` rather than `invalid`: the address may well be fine, and
 * calling a live mailbox invalid is the expensive mistake — the lead is dropped
 * and never re-imported.
 *
 * **This costs a credit per address**, which is why nothing selects it
 * implicitly. See `verification/registry.ts`: the default stays DNS unless
 * `EMAIL_VERIFIER=hunter` says otherwise.
 */

/** Hunter's older three-way verdict, used when `status` is missing. */
function fromResult(result: string | null | undefined): EmailStatus | null {
  switch (result) {
    case "deliverable":
      return "valid";
    case "undeliverable":
      return "invalid";
    case "risky":
      return "risky";
    default:
      return null;
  }
}

/** Exported for the test suite: the mapping table above, as code. */
export function mapHunterStatus(data: HunterVerification): {
  status: EmailStatus;
  reason: string;
} {
  const score = typeof data.score === "number" ? ` Hunter scored it ${data.score}.` : "";

  switch (data.status) {
    case "valid":
      return { status: "valid", reason: `The mailbox accepted mail.${score}` };
    case "invalid":
      return {
        status: "invalid",
        reason: `The mail server refused this mailbox — it would hard-bounce.${score}`,
      };
    case "accept_all":
      return {
        status: "catch_all",
        reason:
          "The domain accepts mail to any address, so nothing was proven about this one.",
      };
    case "disposable":
      return { status: "invalid", reason: "A disposable-inbox provider." };
    case "webmail":
      return {
        status: "risky",
        reason: `A personal webmail address rather than a work one.${score}`,
      };
    case "unknown":
      return { status: "unverified", reason: "Hunter could not reach a verdict." };
    default: {
      const legacy = fromResult(data.result);
      if (legacy) {
        return { status: legacy, reason: `Hunter returned “${data.result}”.${score}` };
      }
      return {
        status: "unverified",
        reason: `Hunter returned a status this system does not recognise (“${data.status ?? "none"}”).`,
      };
    }
  }
}

export interface HunterVerifierOptions {
  /** Injected in tests so the unit suite stays hermetic. */
  client?: HunterClient;
}

export function createHunterVerifier(options: HunterVerifierOptions = {}): EmailVerifier {
  const provider = "hunter";

  function client(): HunterClient {
    if (options.client) return options.client;
    const key = serverEnv().HUNTER_API_KEY;
    if (!key) throw new Error("HUNTER_API_KEY is not set.");
    return createHunterClient({ apiKey: key });
  }

  return {
    id: provider,
    name: "Hunter email verifier",

    availability(): SourceAvailability {
      const key = options.client ? "injected" : serverEnv().HUNTER_API_KEY;
      return key
        ? { configured: true }
        : {
            configured: false,
            reason: "Set HUNTER_API_KEY to enable. Your key is at hunter.io → API keys.",
          };
    },

    async verify(email, signal): Promise<VerificationResult> {
      const normalised = normaliseEmail(email);
      if (!normalised) {
        return {
          status: "invalid",
          reason: "Not a valid email address.",
          provider,
          checkedAt: new Date(),
        };
      }

      let data: HunterVerification;
      try {
        data = await client().verify(normalised, signal);
      } catch (cause) {
        // The interface's rule: never throw for an address it cannot judge. An
        // exhausted quota or a timeout degrades the *confidence* of an import
        // rather than failing it, and `unverified` is the honest answer.
        const message = cause instanceof Error ? cause.message : String(cause);
        return unverified(provider, `Hunter could not be reached: ${message}`);
      }

      if (data.disposable === true) {
        return {
          status: "invalid",
          reason: "A disposable-inbox provider.",
          provider,
          checkedAt: new Date(),
        };
      }

      if (data.block === true) {
        return {
          status: "risky",
          reason:
            "The mail server blocks verification probes, so the mailbox could not be confirmed.",
          provider,
          checkedAt: new Date(),
        };
      }

      const mapped = mapHunterStatus(data);
      return { ...mapped, provider, checkedAt: new Date() };
    },
  };
}
