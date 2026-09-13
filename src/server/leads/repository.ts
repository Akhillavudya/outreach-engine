import { inArray } from "drizzle-orm";

import type { ScopedDb } from "@/server/db/scoped";

import type { NormalisedCompany } from "./validate";

/**
 * The database side of lead ingestion: duplicate lookups, company resolution,
 * tag resolution.
 *
 * Everything here goes through `ScopedDb`, so every statement carries a
 * `workspace_id` filter it did not have to remember to add (§0 rule 9), and
 * every write lands in `auditLog` in the same transaction.
 *
 * The batching is not premature optimisation. A 5,000-row import that looks
 * each address up individually issues 5,000 round trips before it writes
 * anything, and the operator is watching a progress bar the whole time.
 */

/** Well below Postgres's 65,535 parameter ceiling. */
const LOOKUP_CHUNK = 500;

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Postgres unique-violation SQLSTATE.
 *
 * §0 rule 7 wants constraints to be the idempotency mechanism rather than a
 * check-then-write, which means a conflict is an *expected* outcome that has to
 * be recognised rather than an error to propagate.
 *
 * **The cause chain has to be walked.** Drizzle does not surface the driver's
 * error directly — it wraps it in a `DrizzleQueryError` carrying the failed SQL,
 * and hangs the original `PostgresError` off `cause`. Checking `error.code` on
 * the outer object therefore finds nothing, and every `catch` guarded by this
 * predicate rethrows the conflict it was written to absorb. That is silent while
 * conflicts stay rare: the callers all pre-check before inserting, so the
 * constraint only fires under genuine concurrency — a second import running at
 * the same moment — which is exactly the case the fallbacks exist for and
 * exactly the case a test does not naturally produce.
 *
 * The loop is bounded because an error whose `cause` points back at itself
 * would otherwise hang the request rather than fail it.
 */
export function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;

  for (let depth = 0; depth < 5 && current; depth += 1) {
    if (typeof current !== "object") return false;
    if ("code" in current && (current as { code?: unknown }).code === "23505")
      return true;
    current = (current as { cause?: unknown }).cause;
  }

  return false;
}

export interface ExistingLeadMatches {
  /** Normalised address → id of the lead already holding it. */
  byEmail: Map<string, string>;
  byLinkedIn: Map<string, string>;
}

/**
 * Finds leads already holding any of these addresses or profile URLs.
 *
 * Matches the two columns §4 makes unique per workspace. The soft key is
 * deliberately not checked here — §4 says it is "surfaced in the import preview
 * as 'possible duplicate'", a judgement for the operator, not a rule the
 * importer applies on their behalf.
 */
export async function findExistingLeads(
  data: ScopedDb,
  emails: readonly string[],
  linkedinUrls: readonly string[],
): Promise<ExistingLeadMatches> {
  const byEmail = new Map<string, string>();
  const byLinkedIn = new Map<string, string>();

  for (const group of chunk([...new Set(emails)], LOOKUP_CHUNK)) {
    const rows = await data.leads.findMany({ where: (t) => inArray(t.email, group) });
    for (const row of rows) if (row.email) byEmail.set(row.email.toLowerCase(), row.id);
  }

  for (const group of chunk([...new Set(linkedinUrls)], LOOKUP_CHUNK)) {
    const rows = await data.leads.findMany({
      where: (t) => inArray(t.linkedinUrl, group),
    });
    for (const row of rows) if (row.linkedinUrl) byLinkedIn.set(row.linkedinUrl, row.id);
  }

  return { byEmail, byLinkedIn };
}

/** Leads that already share a soft key, for the preview's "possible duplicate". */
export async function findSoftDuplicateKeys(
  data: ScopedDb,
  keys: readonly string[],
): Promise<Set<string>> {
  const found = new Set<string>();
  if (keys.length === 0) return found;

  // The soft key is `domain|name`, and `domain` is only ever derived from a
  // company, so the candidate set is "leads at these companies" — cheap to
  // narrow by domain first and compare names in memory.
  const domains = [...new Set(keys.map((key) => key.split("|")[0] ?? ""))].filter(
    Boolean,
  );

  const companyIds = new Map<string, string>();
  for (const group of chunk(domains, LOOKUP_CHUNK)) {
    const rows = await data.companies.findMany({
      where: (t) => inArray(t.domain, group),
    });
    for (const row of rows)
      if (row.domain) companyIds.set(row.id, row.domain.toLowerCase());
  }
  if (companyIds.size === 0) return found;

  const wanted = new Set(keys);
  for (const group of chunk([...companyIds.keys()], LOOKUP_CHUNK)) {
    const rows = await data.leads.findMany({
      where: (t) => inArray(t.companyId, group),
    });
    for (const row of rows) {
      const domain = row.companyId ? companyIds.get(row.companyId) : undefined;
      if (!domain) continue;
      const name = `${row.firstName ?? ""}${row.lastName ?? ""}`
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "");
      const key = `${domain}|${name}`;
      if (wanted.has(key)) found.add(key);
    }
  }

  return found;
}

/**
 * Resolves companies to ids, creating the ones that do not exist.
 *
 * Keyed on domain where there is one, because that is what §4 makes unique.
 * A company with no domain is matched by exact name instead — weaker, but the
 * alternative is a new `companies` row for every lead at a company the operator
 * only knows by name, which would make the lead table's company column useless
 * for grouping.
 *
 * @returns Lookup from the caller's key (domain, or `name:<lowercased>`) to id.
 */
export async function resolveCompanies(
  data: ScopedDb,
  companies: readonly NormalisedCompany[],
): Promise<Map<string, string>> {
  const resolved = new Map<string, string>();
  if (companies.length === 0) return resolved;

  const byKey = new Map<string, NormalisedCompany>();
  for (const company of companies) {
    const key = companyKey(company);
    if (key && !byKey.has(key)) byKey.set(key, company);
  }

  // Existing rows are kept, not just their ids: a company the workspace already
  // knows may be missing the facts §6's gate counts, because the earlier import
  // that created it did not carry them. See `backfillCompanyFacts`.
  const existing = new Map<string, CompanyRow>();

  const domains = [...byKey.keys()].filter((key) => !key.startsWith("name:"));
  for (const group of chunk(domains, LOOKUP_CHUNK)) {
    const rows = await data.companies.findMany({
      where: (t) => inArray(t.domain, group),
    });
    for (const row of rows) {
      if (!row.domain) continue;
      resolved.set(row.domain.toLowerCase(), row.id);
      existing.set(row.domain.toLowerCase(), row);
    }
  }

  const names = [...byKey.entries()]
    .filter(([key]) => key.startsWith("name:"))
    .map(([, company]) => company.name)
    .filter((name): name is string => name !== null);

  for (const group of chunk([...new Set(names)], LOOKUP_CHUNK)) {
    const rows = await data.companies.findMany({ where: (t) => inArray(t.name, group) });
    for (const row of rows) {
      // Only claim rows that genuinely have no domain — a named match against a
      // company that *does* have a domain would merge two distinct businesses
      // that happen to share a name.
      if (row.domain) continue;
      const key = `name:${row.name.toLowerCase()}`;
      if (!resolved.has(key)) {
        resolved.set(key, row.id);
        existing.set(key, row);
      }
    }
  }

  for (const [key, company] of byKey) {
    if (resolved.has(key)) continue;
    try {
      const created = await data.companies.insert({
        name: company.name ?? company.domain ?? "Unknown",
        domain: company.domain,
        website: company.website,
        industry: company.industry,
        sizeBucket: company.sizeBucket,
        city: company.city,
        country: company.country,
        description: company.description,
        keywords: company.keywords.length > 0 ? company.keywords : null,
        foundedYear: company.foundedYear,
        hiringSignal: company.hiringSignal,
        fundingStage: company.fundingStage,
        raw: company.raw ?? null,
      });
      resolved.set(key, created.id);
    } catch (error) {
      // A concurrent import created it between the lookup and the insert. The
      // unique index did its job; read back the winner.
      if (!isUniqueViolation(error) || !company.domain) throw error;
      const rows = await data.companies.findMany({
        where: (t) => inArray(t.domain, [company.domain ?? ""]),
      });
      const row = rows[0];
      if (!row) throw error;
      resolved.set(key, row.id);
    }
  }

  await backfillCompanyFacts(data, byKey, existing);

  return resolved;
}

type CompanyRow = Awaited<ReturnType<ScopedDb["companies"]["findMany"]>>[number];

/**
 * Fills blank fact columns on companies the workspace already had.
 *
 * Without this, the operator's first wide export is wasted on every company a
 * narrower import already created: `resolveCompanies` would find the existing
 * row, return its id, and silently discard the description and keywords that
 * arrived with it — so those leads would tier low forever for want of data that
 * was in the file.
 *
 * **Blank columns only.** A value already on the row was either imported from a
 * source the operator chose or typed by them, and a later CSV is not evidence
 * that it is wrong. Overwriting would make re-importing an old file a
 * destructive act, which is not what anyone expects an import to be.
 */
async function backfillCompanyFacts(
  data: ScopedDb,
  byKey: ReadonlyMap<string, NormalisedCompany>,
  existing: ReadonlyMap<string, CompanyRow>,
): Promise<void> {
  for (const [key, company] of byKey) {
    const row = existing.get(key);
    if (!row) continue;

    const patch: {
      description?: string;
      keywords?: string[];
      foundedYear?: number;
      hiringSignal?: string;
      fundingStage?: string;
    } = {};

    if (row.description === null && company.description !== null) {
      patch.description = company.description;
    }
    if (
      (row.keywords === null || row.keywords.length === 0) &&
      company.keywords.length > 0
    ) {
      patch.keywords = company.keywords;
    }
    if (row.foundedYear === null && company.foundedYear !== null) {
      patch.foundedYear = company.foundedYear;
    }
    // Backfilled like the rest: a re-import that finally carries the hiring
    // column fills it in, but never overwrites a value already there. The
    // operator's own research outranks a later file.
    if (row.hiringSignal === null && company.hiringSignal !== null) {
      patch.hiringSignal = company.hiringSignal;
    }
    if (row.fundingStage === null && company.fundingStage !== null) {
      patch.fundingStage = company.fundingStage;
    }

    if (Object.keys(patch).length === 0) continue;
    await data.companies.update(row.id, patch, "company.enrich");
  }
}

/** The key {@link resolveCompanies} indexes a company by. */
export function companyKey(company: NormalisedCompany | null): string | null {
  if (!company) return null;
  if (company.domain) return company.domain.toLowerCase();
  if (company.name) return `name:${company.name.toLowerCase()}`;
  return null;
}

/**
 * Resolves tag names to ids, creating the missing ones.
 *
 * `tags.name` is `citext` and unique per workspace, so `Priority` and
 * `priority` are one tag — which is what the operator means, and what stops an
 * import from silently doubling their tag list.
 */
export async function resolveTags(
  data: ScopedDb,
  names: readonly string[],
): Promise<Map<string, string>> {
  const resolved = new Map<string, string>();
  const unique = [...new Set(names.map((name) => name.trim()).filter(Boolean))];
  if (unique.length === 0) return resolved;

  for (const group of chunk(unique, LOOKUP_CHUNK)) {
    const rows = await data.tags.findMany({ where: (t) => inArray(t.name, group) });
    for (const row of rows) resolved.set(row.name.toLowerCase(), row.id);
  }

  for (const name of unique) {
    if (resolved.has(name.toLowerCase())) continue;
    try {
      const created = await data.tags.insert({ name });
      resolved.set(name.toLowerCase(), created.id);
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const rows = await data.tags.findMany({ where: (t) => inArray(t.name, [name]) });
      const row = rows[0];
      if (!row) throw error;
      resolved.set(name.toLowerCase(), row.id);
    }
  }

  return resolved;
}
