import { Resolver } from "node:dns/promises";

import { emailDomain, isRoleAddress, normaliseEmail } from "../normalise";
import type { SourceAvailability } from "../sources/types";
import { unverified, type EmailVerifier, type VerificationResult } from "./types";

/**
 * Verification by syntax, disposable-domain list, and MX record.
 *
 * This is the free implementation of {@link EmailVerifier}, and it is honest
 * about its ceiling: it proves an address *cannot* receive mail, never that it
 * can. Those are different claims and conflating them is how a "verified" list
 * still bounces.
 *
 * | Verdict       | Meaning here                                                     |
 * | ------------- | ---------------------------------------------------------------- |
 * | `invalid`     | Malformed, disposable, or the domain publishes no way to accept mail. Will bounce. |
 * | `risky`       | Deliverable but a poor target — a role address such as `info@`.    |
 * | `valid`       | Domain accepts mail. The *mailbox* is unproven.                    |
 * | `catch_all`   | Never returned. See below.                                         |
 * | `unverified`  | The check could not run — resolver failure, timeout.               |
 *
 * `catch_all` is deliberately unreachable from here. Detecting it requires an
 * SMTP `RCPT TO` probe against a deliberately fake address, which means opening
 * a connection to a stranger's mail server and pretending to send. That gets
 * the source IP blocklisted, and §3.3 exists precisely to protect the
 * operator's sending reputation. A paid verifier does this from its own
 * infrastructure, which is a large part of what the money buys — the enum value
 * is in the schema for when one is installed.
 */

/**
 * Domains that hand out throwaway inboxes.
 *
 * A short list on purpose: it covers the providers that actually appear in
 * bought lists and web-form signups, and a comprehensive one belongs in a data
 * file that is updated, not in source that goes stale silently. A domain not on
 * this list still faces the MX check.
 */
const DISPOSABLE_DOMAINS = new Set([
  "0-mail.com",
  "10minutemail.com",
  "20minutemail.com",
  "discard.email",
  "dispostable.com",
  "fakeinbox.com",
  "getairmail.com",
  "getnada.com",
  "guerrillamail.com",
  "inboxbear.com",
  "mail-temporaire.fr",
  "mailinator.com",
  "maildrop.cc",
  "mailnesia.com",
  "mintemail.com",
  "mohmal.com",
  "sharklasers.com",
  "spam4.me",
  "temp-mail.org",
  "tempmail.com",
  "tempmailo.com",
  "throwawaymail.com",
  "trashmail.com",
  "yopmail.com",
]);

/** DNS answers, memoised per domain for the life of the process. */
interface DomainVerdict {
  acceptsMail: boolean;
  detail: string;
}

const DEFAULT_TTL_MS = 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 5_000;

export interface DnsVerifierOptions {
  /** How long a domain's DNS answer is reused. */
  cacheTtlMs?: number;
  /** Per-lookup ceiling. The public resolvers are usually far under this. */
  timeoutMs?: number;
  /**
   * Resolver override, for tests. The default uses the system resolver, which
   * is the right choice in production and unavailable in a hermetic unit test.
   */
  lookupMx?: (domain: string, signal: AbortSignal) => Promise<{ exchange: string }[]>;
  /** Fallback A/AAAA probe: RFC 5321 §5.1 permits mail to a domain with no MX. */
  lookupAddress?: (domain: string, signal: AbortSignal) => Promise<string[]>;
}

function systemResolver(): Resolver {
  return new Resolver({ timeout: DEFAULT_TIMEOUT_MS, tries: 2 });
}

/**
 * Runs `work` under a deadline, cancelling it if the caller aborts.
 *
 * `node:dns`'s promise API has its own `tries`/`timeout`, but a hung resolver
 * can still outlast them; §0 rule 6 wants every external call to have a
 * timeout that is actually enforced by us.
 */
async function withDeadline<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  external?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("dns timeout")), timeoutMs);
  const forward = () => controller.abort(external?.reason);
  external?.addEventListener("abort", forward, { once: true });

  try {
    return await work(controller.signal);
  } finally {
    clearTimeout(timer);
    external?.removeEventListener("abort", forward);
  }
}

/**
 * @param options.lookupMx Injected in tests so the unit suite stays hermetic —
 *   `PLAN.md` §2's testing rules allow no network in `npm run test`.
 */
export function createDnsVerifier(options: DnsVerifierOptions = {}): EmailVerifier {
  const ttl = options.cacheTtlMs ?? DEFAULT_TTL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cache = new Map<string, { verdict: DomainVerdict; expiresAt: number }>();

  const lookupMx =
    options.lookupMx ??
    ((domain: string) =>
      systemResolver()
        .resolveMx(domain)
        .then((rows) => rows));

  const lookupAddress =
    options.lookupAddress ?? ((domain: string) => systemResolver().resolve4(domain));

  async function domainVerdict(
    domain: string,
    signal?: AbortSignal,
  ): Promise<DomainVerdict | null> {
    const cached = cache.get(domain);
    if (cached && cached.expiresAt > Date.now()) return cached.verdict;

    let verdict: DomainVerdict;
    try {
      const mx = await withDeadline((s) => lookupMx(domain, s), timeoutMs, signal);
      if (mx.length > 0) {
        verdict = { acceptsMail: true, detail: `MX ${mx[0]?.exchange ?? "present"}` };
      } else {
        // An empty MX set is not the same as NXDOMAIN — fall through to A.
        const addresses = await withDeadline(
          (s) => lookupAddress(domain, s),
          timeoutMs,
          signal,
        );
        verdict =
          addresses.length > 0
            ? { acceptsMail: true, detail: "no MX, but an A record accepts mail" }
            : { acceptsMail: false, detail: "the domain has no MX and no A record" };
      }
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException | undefined)?.code;
      // ENOTFOUND / NXDOMAIN are answers: the domain does not exist. Anything
      // else (SERVFAIL, timeout, EAI_AGAIN) is our failure, not the address's.
      if (code === "ENOTFOUND" || code === "NXDOMAIN") {
        verdict = { acceptsMail: false, detail: "the domain does not exist" };
      } else {
        return null;
      }
    }

    cache.set(domain, { verdict, expiresAt: Date.now() + ttl });
    return verdict;
  }

  return {
    id: "dns",
    name: "DNS & MX check",

    availability(): SourceAvailability {
      // No key, no account, no quota — it only needs a resolver.
      return { configured: true };
    },

    async verify(email, signal): Promise<VerificationResult> {
      const provider = "dns";
      const checkedAt = new Date();

      const normalised = normaliseEmail(email);
      if (!normalised) {
        return {
          status: "invalid",
          reason: "Not a valid email address.",
          provider,
          checkedAt,
        };
      }

      const domain = emailDomain(normalised);
      if (!domain) {
        return {
          status: "invalid",
          reason: "The address has no domain.",
          provider,
          checkedAt,
        };
      }

      if (DISPOSABLE_DOMAINS.has(domain)) {
        return {
          status: "invalid",
          reason: `${domain} is a disposable-inbox provider.`,
          provider,
          checkedAt,
        };
      }

      const verdict = await domainVerdict(domain, signal);
      if (!verdict) {
        return unverified(provider, `DNS lookup for ${domain} did not complete.`);
      }

      if (!verdict.acceptsMail) {
        return {
          status: "invalid",
          reason: `Cannot receive mail — ${verdict.detail}.`,
          provider,
          checkedAt: new Date(),
        };
      }

      if (isRoleAddress(normalised)) {
        return {
          status: "risky",
          reason:
            "Role address — it reaches a shared inbox rather than a person, so a personalised opening will not land.",
          provider,
          checkedAt: new Date(),
        };
      }

      return {
        status: "valid",
        reason: `Domain accepts mail (${verdict.detail}). The mailbox itself was not probed.`,
        provider,
        checkedAt: new Date(),
      };
    },
  };
}
