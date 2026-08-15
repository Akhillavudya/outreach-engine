import { probeUrl, type ProbeOutcome } from "@/server/clients/website-probe";

import type { InstagramWebStatus } from "./repository";

/**
 * Does the link in this account's bio actually go anywhere?
 *
 * The single most useful thing this application can know about a prospect, and
 * the reason is commercial rather than technical: a business with no site and a
 * business whose domain lapsed last spring are the two easiest conversations to
 * open, and neither is visible from the Instagram profile. The bio shows a link;
 * whether it resolves is a fact only an HTTP request can establish.
 *
 * ## The split
 *
 * Everything in this file is pure. The request itself lives in
 * `src/server/clients/website-probe.ts`, where §0 rule 6 requires network calls
 * to live, and this module decides what its outcome *means*. That line is the
 * same one `serp.ts` draws, and it is drawn here for the same payoff: every
 * judgement worth arguing about — is a 403 dead? is a redirect to a registrar
 * parked? — is settled in a function a unit test can call without a network.
 *
 * ## Why this is a worker job and not a render-time lookup
 *
 * Two hundred businesses on a page is two hundred requests to two hundred
 * unrelated hosts, several of which will hang for the full timeout. That is not
 * a page load. The status is therefore stored on the row and refreshed by
 * `instagram.webcheck`, and the column shows what was last true rather than what
 * is true this millisecond.
 */

export type { ProbeOutcome };

/** Hostnames whose presence in a *final* URL means the domain is for sale. */
const PARKING_HOSTS = [
  "sedoparking.com",
  "sedo.com",
  "afternic.com",
  "dan.com",
  "undeveloped.com",
  "bodis.com",
  "parkingcrew.net",
  "above.com",
  "hugedomains.com",
  "domainmarket.com",
  "buydomains.com",
  "namecheap.com/domains/registration",
  "godaddy.com/forsale",
  "cashparking.com",
];

/**
 * Body text that means a registrar is answering instead of a business.
 *
 * Checked against the first few kilobytes only. A parked page is a placeholder —
 * whatever it is going to say, it says in the `<title>` and the first heading —
 * and reading a full response body from an untrusted host to look for a string
 * near the top would be a way to be handed a hundred megabytes.
 */
const PARKING_PHRASES = [
  "this domain is for sale",
  "domain is for sale",
  "buy this domain",
  "the domain name",
  "domain parking",
  "parked free, courtesy",
  "future home of something quite cool",
  "this webpage is parked",
  "coming soon",
  "under construction",
];

export interface WebCheck {
  status: InstagramWebStatus;
  statusCode: number | null;
}

/**
 * Turns what the probe saw into the column the operator sorts on.
 *
 * The judgements, and why each falls where it does:
 *
 *  - **No URL at all → `none`.** Not "dead". The business never claimed to have
 *    a site, and the pitch is a different one.
 *  - **Transport failure → `dead`.** DNS that does not resolve, a connection
 *    refused, a TLS handshake that fails, a host that never answers. This is the
 *    lapsed-domain case and it is the highest-value signal here.
 *  - **A parking page → `parked`,** whether it arrived as a redirect to a known
 *    parking host or as a placeholder body. Commercially this is `dead` with a
 *    receipt: they are still paying the registrar.
 *  - **5xx → `dead`.** Their server is broken. Whether it is broken permanently
 *    is not knowable from one request, which is what `webCheckedAt` and a
 *    re-probe are for.
 *  - **404 and 410 → `dead`.** The specific page in the bio is gone.
 *  - **401, 403, 405, 429 → `live`.** This is the one that looks wrong and is
 *    not. Every one of those means a server *is there and is talking* — it is
 *    refusing this particular request, from a bot, with a bot's User-Agent.
 *    Cloudflare returns 403 to unknown agents in front of perfectly healthy
 *    sites all day. Calling that "dead" would put a working business at the top
 *    of a list headed "their website is broken", which is the single most
 *    embarrassing thing this feature could do.
 *  - **Anything else 2xx/3xx → `live`.**
 */
export function classify(url: string | null, outcome: ProbeOutcome | null): WebCheck {
  if (!url || !url.trim()) return { status: "none", statusCode: null };
  if (!outcome) return { status: "unknown", statusCode: null };

  if (outcome.transportError !== null) {
    return { status: "dead", statusCode: null };
  }

  const code = outcome.statusCode;
  if (code === null) return { status: "unknown", statusCode: null };

  if (isParked(outcome)) return { status: "parked", statusCode: code };

  // Refusing a bot is a sign of life, not of death. See the doc comment.
  if (code === 401 || code === 403 || code === 405 || code === 429) {
    return { status: "live", statusCode: code };
  }

  if (code >= 400) return { status: "dead", statusCode: code };

  return { status: "live", statusCode: code };
}

function isParked(outcome: ProbeOutcome): boolean {
  const finalUrl = outcome.finalUrl?.toLowerCase() ?? "";
  if (PARKING_HOSTS.some((host) => finalUrl.includes(host))) return true;

  const body = outcome.bodySample ?? "";
  if (!body) return false;
  return PARKING_PHRASES.some((phrase) => body.includes(phrase));
}

/**
 * Probes one URL and classifies the result, which is what every caller wants.
 *
 * `http://` and `https://`-less bio links are common — businesses write
 * "myshop.in" — so a bare host is given a scheme rather than failing. Anything
 * that is still not a parseable URL after that is `none`: the bio contained
 * something, but not a link.
 */
export async function checkWebsite(
  rawUrl: string | null | undefined,
  signal?: AbortSignal,
): Promise<WebCheck> {
  const url = normaliseUrl(rawUrl);
  if (!url) return { status: "none", statusCode: null };
  return classify(url, await probeUrl(url, signal));
}

/** A bio link made into something `fetch` will accept, or `null`. */
export function normaliseUrl(raw: string | null | undefined): string | null {
  const value = (raw ?? "").trim();
  if (!value) return null;

  // A scheme that is already present is honoured, never prefixed. Prefixing
  // blindly turns `mailto:hi@example.com` into `https://mailto:hi@example.com`,
  // which parses cleanly — `mailto:hi` becomes userinfo — and probes a host the
  // bio never mentioned. Anything not http(s) is rejected below.
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(value);
  const withScheme = hasScheme ? value : `https://${value}`;

  try {
    const parsed = new URL(withScheme);
    // Only the web. A `mailto:` or a `tel:` in this column is a mis-parse
    // upstream, and probing it is meaningless.
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname.includes(".")) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}
