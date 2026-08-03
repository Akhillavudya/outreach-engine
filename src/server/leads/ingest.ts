import type { ScopedDb } from "@/server/db/scoped";
import type { TenantInsert } from "@/server/db/tenancy";

import {
  companyKey,
  findExistingLeads,
  findSoftDuplicateKeys,
  isUniqueViolation,
  resolveCompanies,
  resolveTags,
} from "./repository";
import type { ConsentBasis, LeadSourceId } from "./sources/types";
import { findSuppressed } from "./suppression";
import type { EmailVerifier } from "./verification/types";
import type { NormalisedLead, RowIssue } from "./validate";

/**
 * Turns validated prospects into rows — the one path by which a lead enters the
 * database, whichever adapter found them.
 *
 * Order matters and is not arbitrary:
 *
 *   suppression → duplicates → soft duplicates → companies → tags →
 *   verification → insert
 *
 * Suppression comes first because §3.2 makes it absolute: an address on the
 * list must not become a lead at all, so spending a DNS lookup or creating a
 * company row for one would be work done on behalf of someone who has already
 * said no. Verification comes last because it is the only step that costs a
 * network call, and by then the set has been narrowed to rows that will
 * actually be written.
 */

export type IngestOutcome =
  | {
      kind: "created";
      leadId: string;
      warnings: RowIssue[];
      /**
       * §4's soft key — same company domain, same name — matched something.
       *
       * The lead was created regardless. This is a flag for the operator to
       * review, not a rejection: two people called Priya Sharma at one company
       * is unusual but real, and the system cannot tell that case from a
       * genuine re-entry under a second address. Refusing the row would be it
       * overruling the operator on a judgement only they can make.
       */
      possibleDuplicate: boolean;
    }
  | {
      kind: "duplicate";
      existingLeadId: string | null;
      /** `in_file` means the *same import* already carried this prospect. */
      on: "email" | "linkedin" | "in_file";
    }
  | { kind: "suppressed"; email: string }
  | { kind: "failed"; issues: RowIssue[] };

export interface IngestOptions {
  source: LeadSourceId;
  consentBasis: ConsentBasis;
  /** Null skips verification; addresses stay `unverified`. */
  verifier: EmailVerifier | null;
  ownerId?: string | null;
  /** Extra tags applied to every lead in the batch, e.g. the import's own tag. */
  extraTags?: readonly string[];
  signal?: AbortSignal;
}

/**
 * Concurrent verifications.
 *
 * The DNS verifier caches per domain, so a 500-row file of one company is one
 * lookup; a file of 500 different companies is 500. Eight at a time keeps that
 * off the critical path without becoming a burst that a resolver rate-limits.
 */
const VERIFY_CONCURRENCY = 8;

async function verifyAll(
  verifier: EmailVerifier,
  emails: readonly string[],
  signal?: AbortSignal,
): Promise<Map<string, Awaited<ReturnType<EmailVerifier["verify"]>>>> {
  const results = new Map<string, Awaited<ReturnType<EmailVerifier["verify"]>>>();
  const queue = [...new Set(emails)];
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < queue.length) {
      if (signal?.aborted) return;
      const index = cursor;
      cursor += 1;
      const email = queue[index];
      if (!email) continue;
      results.set(email, await verifier.verify(email, signal));
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(VERIFY_CONCURRENCY, queue.length) }, worker),
  );
  return results;
}

/**
 * Ingests one batch, returning an outcome per input in the same order.
 *
 * Same order is a contract, not a convenience: the CSV importer pairs each
 * outcome with the physical line it came from to build the error report, and a
 * reordered result would attribute every row's fate to its neighbour.
 */
export async function ingestBatch(
  data: ScopedDb,
  leads: readonly NormalisedLead[],
  options: IngestOptions,
): Promise<IngestOutcome[]> {
  const outcomes = new Array<IngestOutcome | undefined>(leads.length);
  if (leads.length === 0) return [];

  // --- 1. Suppression (§3.2) ----------------------------------------------
  const emails = leads.map((lead) => lead.email).filter(isString);
  const suppressed = await findSuppressed(data, emails);

  // --- 2. Duplicates -------------------------------------------------------
  const existing = await findExistingLeads(
    data,
    emails,
    leads.map((lead) => lead.linkedinUrl).filter(isString),
  );

  const seenEmails = new Set<string>();
  const seenLinkedIn = new Set<string>();
  const admitted: { index: number; lead: NormalisedLead }[] = [];

  for (const [index, lead] of leads.entries()) {
    if (lead.email && suppressed.has(lead.email)) {
      outcomes[index] = { kind: "suppressed", email: lead.email };
      continue;
    }

    const existingByEmail = lead.email ? existing.byEmail.get(lead.email) : undefined;
    if (existingByEmail) {
      outcomes[index] = {
        kind: "duplicate",
        existingLeadId: existingByEmail,
        on: "email",
      };
      continue;
    }

    const existingByLinkedIn = lead.linkedinUrl
      ? existing.byLinkedIn.get(lead.linkedinUrl)
      : undefined;
    if (existingByLinkedIn) {
      outcomes[index] = {
        kind: "duplicate",
        existingLeadId: existingByLinkedIn,
        on: "linkedin",
      };
      continue;
    }

    // Within the file itself. A CSV that lists the same person twice is
    // ordinary, and the second occurrence is a duplicate of the first even
    // though nothing is in the database yet.
    if (lead.email && seenEmails.has(lead.email)) {
      outcomes[index] = { kind: "duplicate", existingLeadId: null, on: "in_file" };
      continue;
    }
    if (lead.linkedinUrl && seenLinkedIn.has(lead.linkedinUrl)) {
      outcomes[index] = { kind: "duplicate", existingLeadId: null, on: "in_file" };
      continue;
    }

    if (lead.email) seenEmails.add(lead.email);
    if (lead.linkedinUrl) seenLinkedIn.add(lead.linkedinUrl);
    admitted.push({ index, lead });
  }

  if (admitted.length === 0) return outcomes.map(orFailed);

  // --- 3. Soft duplicates (§4) ---------------------------------------------
  // Reported, never enforced — see the `possibleDuplicate` comment above. This
  // has to run before the insert: afterwards every admitted lead would match
  // its own freshly written row and the whole batch would flag itself.
  const softInDb = await findSoftDuplicateKeys(
    data,
    admitted.map(({ lead }) => lead.dedupe.soft).filter(isString),
  );

  const seenSoft = new Set<string>();
  const softFlagged = new Set<number>();
  for (const [position, { lead }] of admitted.entries()) {
    const key = lead.dedupe.soft;
    if (!key) continue;
    if (softInDb.has(key) || seenSoft.has(key)) softFlagged.add(position);
    seenSoft.add(key);
  }

  // --- 4. Companies --------------------------------------------------------
  const companyIds = await resolveCompanies(
    data,
    admitted.map(({ lead }) => lead.company).filter(isNotNull),
  );

  // --- 5. Tags -------------------------------------------------------------
  const tagNames = [
    ...admitted.flatMap(({ lead }) => lead.tags),
    ...(options.extraTags ?? []),
  ];
  const tagIds = await resolveTags(data, tagNames);

  // --- 6. Verification -----------------------------------------------------
  const verifications = options.verifier
    ? await verifyAll(
        options.verifier,
        admitted.map(({ lead }) => lead.email).filter(isString),
        options.signal,
      )
    : new Map();

  // --- 7. Insert -----------------------------------------------------------
  const values: TenantInsert<"leads">[] = admitted.map(({ lead }) => {
    const verification = lead.email ? verifications.get(lead.email) : undefined;
    const key = companyKey(lead.company);
    return {
      companyId: key ? (companyIds.get(key) ?? null) : null,
      firstName: lead.firstName,
      lastName: lead.lastName,
      title: lead.title,
      headline: lead.headline,
      email: lead.email,
      emailStatus: verification?.status ?? "unverified",
      emailVerifiedAt: verification ? verification.checkedAt : null,
      phone: lead.phone,
      linkedinUrl: lead.linkedinUrl,
      source: options.source,
      sourceDetail: lead.sourceDetail,
      consentBasis: options.consentBasis,
      acquiredAt: new Date(),
      city: lead.city,
      country: lead.country,
      timezone: lead.timezone,
      ownerId: options.ownerId ?? null,
      notes: lead.notes,
    };
  });

  const inserted = await insertLeads(data, values);

  const createdLeadIds: string[] = [];
  const leadTagValues: TenantInsert<"leadTags">[] = [];
  const activityValues: TenantInsert<"activities">[] = [];

  for (const [position, { index, lead }] of admitted.entries()) {
    const result = inserted[position];
    if (!result || result.kind === "conflict") {
      // The unique index caught what the pre-check could not: another request
      // wrote this address between the lookup and the insert. §0 rule 7 —
      // the constraint is the mechanism, and losing the race is a duplicate.
      outcomes[index] = {
        kind: "duplicate",
        existingLeadId: null,
        on: lead.email ? "email" : "linkedin",
      };
      continue;
    }

    createdLeadIds.push(result.id);
    outcomes[index] = {
      kind: "created",
      leadId: result.id,
      warnings: [],
      possibleDuplicate: softFlagged.has(position),
    };

    for (const name of new Set([...lead.tags, ...(options.extraTags ?? [])])) {
      const tagId = tagIds.get(name.toLowerCase());
      if (tagId) leadTagValues.push({ leadId: result.id, tagId });
    }

    activityValues.push({
      leadId: result.id,
      actor: options.ownerId ? "user" : "system",
      type: "lead_created",
      summary: `Lead added from ${options.source}${lead.sourceDetail ? ` (${lead.sourceDetail})` : ""}`,
      metadata: {
        source: options.source,
        consentBasis: options.consentBasis,
        emailStatus: values[position]?.emailStatus ?? "unverified",
      },
    });
  }

  // §4: `activities` is "the 'last interaction' timeline; every state change in
  // the system writes here". A lead coming into existence is one.
  if (activityValues.length > 0) {
    await data.activities.insertMany(activityValues, "lead.import");
  }
  if (leadTagValues.length > 0) {
    await insertLeadTags(data, leadTagValues);
  }

  return outcomes.map(orFailed);
}

type InsertResult = { kind: "inserted"; id: string } | { kind: "conflict" };

/**
 * Inserts a batch, falling back to one-by-one if the batch conflicts.
 *
 * Postgres aborts the whole transaction on a constraint violation, so a single
 * racing duplicate would otherwise discard every good row alongside it. The
 * fast path is one statement; the slow path only runs when a race actually
 * happened, which for a single-operator system is close to never.
 */
async function insertLeads(
  data: ScopedDb,
  values: readonly TenantInsert<"leads">[],
): Promise<InsertResult[]> {
  if (values.length === 0) return [];

  try {
    const rows = await data.leads.insertMany([...values], "lead.import");
    return rows.map((row) => ({ kind: "inserted", id: row.id }) as const);
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
  }

  const results: InsertResult[] = [];
  for (const value of values) {
    try {
      const row = await data.leads.insert(value, "lead.import");
      results.push({ kind: "inserted", id: row.id });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      results.push({ kind: "conflict" });
    }
  }
  return results;
}

/**
 * Tag links tolerate conflicts individually: a lead already carrying a tag is
 * the desired end state, not a failure.
 */
async function insertLeadTags(
  data: ScopedDb,
  values: readonly TenantInsert<"leadTags">[],
): Promise<void> {
  try {
    await data.leadTags.insertMany([...values], "lead.tag");
    return;
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
  }

  for (const value of values) {
    try {
      await data.leadTags.insert(value, "lead.tag");
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  }
}

function isString(value: string | null): value is string {
  return value !== null;
}

function isNotNull<T>(value: T | null): value is T {
  return value !== null;
}

/* Every slot is assigned above; this keeps the compiler honest without
   inventing a state that can occur. */
function orFailed(outcome: IngestOutcome | undefined): IngestOutcome {
  return outcome ?? { kind: "failed", issues: [] };
}
