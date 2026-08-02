import type { ScopedDb } from "@/server/db/scoped";

import type { ColumnMapping } from "../csv/mapping";
import { mappingProblems } from "../csv/mapping";
import type { CsvDelimiter } from "../csv/parse";
import { findExistingLeads, findSoftDuplicateKeys } from "../repository";
import { readCsvRows } from "../sources/csv";
import { findSuppressed } from "../suppression";
import { normaliseRawLead, type RowIssue } from "../validate";

/**
 * The dry run — `PLAN.md` §8 Phase 2: "validation preview showing new /
 * duplicate / invalid counts → confirm".
 *
 * The preview reads the entire file, not a sample. Counting only the first
 * hundred rows and extrapolating would be worse than useless: the operator
 * confirms on the strength of these numbers, and "500 new" turning out to be
 * "12 new, 488 duplicates" after they clicked is exactly the surprise this
 * screen exists to prevent.
 *
 * It performs no writes and no network calls. Email verification is skipped
 * here on purpose — it is the only expensive step, and spending several hundred
 * DNS lookups on a file the operator may be about to discard is not a good
 * trade. Verification happens during the run, on the rows that survive.
 */

export type RowVerdict =
  "new" | "duplicate" | "possible_duplicate" | "suppressed" | "invalid";

export interface PreviewRow {
  line: number;
  verdict: RowVerdict;
  /** Enough of the row to recognise it: name, email, company. */
  summary: {
    name: string | null;
    email: string | null;
    company: string | null;
  };
  issues: RowIssue[];
  /** Why it is a duplicate, when it is one. */
  duplicateOn?: "email" | "linkedin" | "in_file" | "name_and_company";
}

export interface PreviewCounts {
  total: number;
  new: number;
  duplicate: number;
  possibleDuplicate: number;
  suppressed: number;
  invalid: number;
}

export interface ImportPreview {
  headers: readonly string[];
  mapping: ColumnMapping;
  delimiter: CsvDelimiter;
  counts: PreviewCounts;
  /** The first {@link SAMPLE_SIZE} rows, for the on-screen table. */
  sample: PreviewRow[];
  /** Rows rejected outright, capped, so the operator can see what went wrong. */
  invalidSample: PreviewRow[];
  /** Structural problems with the mapping itself, not with any row. */
  mappingProblems: string[];
  /** True when the file exceeded the row cap and was read only in part. */
  truncated: boolean;
}

const SAMPLE_SIZE = 25;
const INVALID_SAMPLE_SIZE = 50;

function summarise(
  name: string | null,
  email: string | null,
  company: string | null,
): PreviewRow["summary"] {
  return { name, email, company };
}

export interface PreviewOptions {
  csv: string;
  filename: string;
  mapping: ColumnMapping;
  delimiter?: CsvDelimiter;
}

/**
 * Validates a whole file against the current database state.
 *
 * @param data Scoped to the operator's workspace, so "duplicate" means
 *   duplicate *here* — the same address in another workspace is a different
 *   prospect and must not be visible (§0 rule 9).
 */
export async function previewImport(
  data: ScopedDb,
  options: PreviewOptions,
): Promise<ImportPreview> {
  const rows = [
    ...readCsvRows({
      csv: options.csv,
      mapping: options.mapping,
      filename: options.filename,
      ...(options.delimiter ? { delimiter: options.delimiter } : {}),
    }),
  ];

  // Parse once more only for the header and delimiter the UI echoes back.
  const { parseForImport } = await import("../sources/csv");
  const parsed = parseForImport({
    csv: options.csv,
    ...(options.delimiter ? { delimiter: options.delimiter } : {}),
  });

  interface Candidate {
    line: number;
    summary: PreviewRow["summary"];
    email: string | null;
    linkedinUrl: string | null;
    soft: string | null;
    warnings: RowIssue[];
  }

  const candidates: Candidate[] = [];
  const invalid: PreviewRow[] = [];

  for (const row of rows) {
    const result = normaliseRawLead(row.raw, row.issues);

    if (!result.ok) {
      invalid.push({
        line: row.line,
        verdict: "invalid",
        summary: summarise(
          [row.raw.firstName, row.raw.lastName].filter(Boolean).join(" ") ||
            (row.raw.fullName ?? null),
          row.raw.email ?? null,
          row.raw.company?.name ?? null,
        ),
        issues: result.issues,
      });
      continue;
    }

    const lead = result.lead;
    candidates.push({
      line: row.line,
      summary: summarise(
        [lead.firstName, lead.lastName].filter(Boolean).join(" ") || null,
        lead.email,
        lead.company?.name ?? null,
      ),
      email: lead.email,
      linkedinUrl: lead.linkedinUrl,
      soft: lead.dedupe.soft,
      warnings: result.warnings,
    });
  }

  const emails = candidates.map((c) => c.email).filter(isString);
  const [suppressed, existing, softHits] = await Promise.all([
    findSuppressed(data, emails),
    findExistingLeads(
      data,
      emails,
      candidates.map((c) => c.linkedinUrl).filter(isString),
    ),
    findSoftDuplicateKeys(data, candidates.map((c) => c.soft).filter(isString)),
  ]);

  const counts: PreviewCounts = {
    total: rows.length,
    new: 0,
    duplicate: 0,
    possibleDuplicate: 0,
    suppressed: 0,
    invalid: invalid.length,
  };

  const seenEmails = new Set<string>();
  const seenLinkedIn = new Set<string>();
  const previewRows: PreviewRow[] = [];

  for (const candidate of candidates) {
    let verdict: RowVerdict = "new";
    let duplicateOn: PreviewRow["duplicateOn"];

    if (candidate.email && suppressed.has(candidate.email)) {
      verdict = "suppressed";
      counts.suppressed += 1;
    } else if (candidate.email && existing.byEmail.has(candidate.email)) {
      verdict = "duplicate";
      duplicateOn = "email";
      counts.duplicate += 1;
    } else if (candidate.linkedinUrl && existing.byLinkedIn.has(candidate.linkedinUrl)) {
      verdict = "duplicate";
      duplicateOn = "linkedin";
      counts.duplicate += 1;
    } else if (
      (candidate.email && seenEmails.has(candidate.email)) ||
      (candidate.linkedinUrl && seenLinkedIn.has(candidate.linkedinUrl))
    ) {
      verdict = "duplicate";
      duplicateOn = "in_file";
      counts.duplicate += 1;
    } else {
      // §4's soft key: reported, never enforced. The row will be imported.
      if (candidate.soft && softHits.has(candidate.soft)) {
        verdict = "possible_duplicate";
        duplicateOn = "name_and_company";
        counts.possibleDuplicate += 1;
      }
      counts.new += 1;
      if (candidate.email) seenEmails.add(candidate.email);
      if (candidate.linkedinUrl) seenLinkedIn.add(candidate.linkedinUrl);
    }

    if (previewRows.length < SAMPLE_SIZE) {
      previewRows.push({
        line: candidate.line,
        verdict,
        summary: candidate.summary,
        issues: candidate.warnings,
        ...(duplicateOn ? { duplicateOn } : {}),
      });
    }
  }

  return {
    headers: parsed.headers,
    mapping: options.mapping,
    delimiter: parsed.delimiter,
    counts,
    sample: previewRows,
    invalidSample: invalid.slice(0, INVALID_SAMPLE_SIZE),
    mappingProblems: mappingProblems(options.mapping),
    truncated: parsed.truncated,
  };
}

function isString(value: string | null): value is string {
  return value !== null;
}
