import { createHash } from "node:crypto";

import { inArray } from "drizzle-orm";

import type { ScopedDb } from "@/server/db/scoped";

import { emailDomain, normaliseEmail } from "./normalise";

/**
 * The suppression list — `PLAN.md` §3.2.
 *
 * Addresses are stored as sha256 hashes, never in plaintext. §3.2 requires
 * data-subject deletion to "genuinely purge the lead, messages, replies, and AI
 * generations, while leaving an anonymised suppression hash so the address is
 * never re-imported". A hash satisfies both halves: nothing about the person
 * survives, and the address remains permanently recognisable on re-import.
 *
 * §3.2 places the authoritative check in `message.send`, "immediately before
 * the API call — not at enrolment time", because the list can change between
 * enrolling and sending. That check is Phase 5's. The check here, at import, is
 * an additional and earlier one: it stops a re-imported unsubscriber from ever
 * becoming a lead row in the first place, so they cannot be seen, enrolled, or
 * exported. Neither check replaces the other.
 */

/** sha256 hex of a normalised address. */
export function hashEmail(email: string): string {
  const normalised = normaliseEmail(email) ?? email.trim().toLowerCase();
  return createHash("sha256").update(normalised, "utf8").digest("hex");
}

/**
 * The sentinel hash for a whole-domain block.
 *
 * A domain suppression cannot be expressed by hashing an address, and
 * `suppressions.emailHash` is NOT NULL by design — a nullable key column would
 * let a row exist that matches nothing. Hashing `@example.com` gives
 * domain-wide rows a well-defined, collision-free key in the same column.
 *
 * Note that `suppressions.domain` is *also* populated on ordinary per-address
 * rows, for grouping and reporting. It is therefore not the thing to query for
 * a domain-wide block — this hash is.
 */
export function hashDomain(domain: string): string {
  return createHash("sha256")
    .update(`@${domain.trim().toLowerCase()}`, "utf8")
    .digest("hex");
}

/**
 * Postgres caps a statement's parameters at 65,535. Chunking well below that
 * keeps a 100,000-row import from building one unsendable query.
 */
const LOOKUP_CHUNK = 500;

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Returns the subset of `emails` that must not be imported.
 *
 * Batched rather than per-row: a 5,000-row file would otherwise issue 5,000
 * round trips, and the import is already the slowest thing the operator does.
 *
 * @param emails Normalised addresses. Anything else is hashed as-is and will
 *   simply not match, which would be a silent miss — normalise first.
 */
export async function findSuppressed(
  data: ScopedDb,
  emails: readonly string[],
): Promise<Set<string>> {
  const suppressed = new Set<string>();
  if (emails.length === 0) return suppressed;

  const unique = [...new Set(emails)];

  // One hash per address plus one per distinct domain, looked up together:
  // both kinds of block live in the same column, so one query answers both.
  const byHash = new Map<string, string>();
  for (const email of unique) {
    byHash.set(hashEmail(email), email);
    const domain = emailDomain(email);
    if (domain) {
      const existing = byHash.get(hashDomain(domain));
      // A domain hash maps to many addresses; record it once and expand on hit.
      if (!existing) byHash.set(hashDomain(domain), `@${domain}`);
    }
  }

  const hashes = [...byHash.keys()];
  const hits = new Set<string>();

  for (const group of chunk(hashes, LOOKUP_CHUNK)) {
    const rows = await data.suppressions.findMany({
      where: (t) => inArray(t.emailHash, group),
    });
    for (const row of rows) hits.add(row.emailHash);
  }

  if (hits.size === 0) return suppressed;

  for (const email of unique) {
    if (hits.has(hashEmail(email))) {
      suppressed.add(email);
      continue;
    }
    const domain = emailDomain(email);
    if (domain && hits.has(hashDomain(domain))) suppressed.add(email);
  }

  return suppressed;
}
