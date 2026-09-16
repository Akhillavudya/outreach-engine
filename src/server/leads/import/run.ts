import { z } from "zod";

import { refreshLeadStatistics } from "@/server/db/queries/maintenance";
import type { ScopedDb } from "@/server/db/scoped";

import { columnMappingSchema } from "../csv/mapping";
import { ingestBatch, type IngestOutcome } from "../ingest";
import { readCsvRows, type CsvRow } from "../sources/csv";
import { csvSource } from "../sources/csv";
import { defaultVerifier } from "../verification/registry";
import type { EmailVerifier } from "../verification/types";
import { normaliseRawLead, type NormalisedLead, type RowIssue } from "../validate";

/**
 * Executes a confirmed import — `PLAN.md` §8 Phase 2: "confirm → background
 * import with progress → downloadable error report".
 *
 * The `imports` row *is* the progress state. Nothing about a running import
 * lives in memory: counters are written after every chunk, so a page refresh, a
 * second browser tab, or a redeploy mid-run all see the same truth, and a run
 * that dies leaves a row that says so rather than a spinner that never resolves.
 *
 * Definition of Done for this phase: "Importing the same 500-row CSV twice
 * creates 500 leads and reports 500 duplicates. Malformed rows are reported,
 * never silently dropped." Both properties come from the same design — every
 * row produces exactly one {@link ImportIssue} or one created lead, and the
 * tallies below are derived from those outcomes rather than counted separately.
 */

/**
 * Rows persisted into `imports.errors`.
 *
 * Bounded because a file that is wrong on every line would otherwise turn one
 * database row into a multi-megabyte JSON document. The *counts* stay exact —
 * only the per-row detail is capped, and the report says so.
 */
export const MAX_STORED_ERRORS = 2_000;

/** Rows per database round trip. Large enough to batch, small enough to show progress. */
const CHUNK_SIZE = 200;

/**
 * `possible_duplicate` is the odd one out: the row *was* imported. It is here
 * because §4's soft key is a judgement for the operator, and a count on the
 * preview screen with no way to find out which rows it refers to is not a
 * judgement they can actually make.
 */
export type ImportIssueKind =
  "invalid" | "duplicate" | "possible_duplicate" | "suppressed" | "warning";

export interface ImportIssue {
  line: number;
  kind: ImportIssueKind;
  /** Operator-facing explanation. Becomes a column in the downloaded report. */
  detail: string;
  email: string | null;
  name: string | null;
}

export const importIssueSchema = z.object({
  line: z.number().int(),
  kind: z.enum(["invalid", "duplicate", "possible_duplicate", "suppressed", "warning"]),
  detail: z.string(),
  email: z.string().nullable(),
  name: z.string().nullable(),
});

export const storedErrorsSchema = z.object({
  issues: z.array(importIssueSchema),
  /** True when more issues occurred than {@link MAX_STORED_ERRORS} kept. */
  truncated: z.boolean(),
});

export type StoredErrors = z.infer<typeof storedErrorsSchema>;

/**
 * `imports.mapping` — everything needed to replay this import.
 *
 * The schema comment on the column calls it "replayable for a re-import", which
 * only holds if the delimiter and the options travel with the columns.
 */
export const importSettingsSchema = z.object({
  columns: columnMappingSchema,
  headers: z.array(z.string()),
  delimiter: z.enum([",", ";", "\t", "|"]).optional(),
  /** Off makes the import fast and every address `unverified`. */
  verifyEmails: z.boolean(),
  /** Applied to every lead created by this import. */
  tags: z.array(z.string()),
});

export type ImportSettings = z.infer<typeof importSettingsSchema>;

export interface ImportSummary {
  importId: string;
  rowCount: number;
  createdCount: number;
  duplicateCount: number;
  suppressedCount: number;
  errorCount: number;
  /** Imported anyway — §4's soft key, for the operator to review. */
  possibleDuplicateCount: number;
  status: "completed" | "failed";
  error?: string;
}

export interface RunImportOptions {
  /** Null disables verification regardless of the stored setting. */
  verifier?: EmailVerifier | null;
  ownerId?: string | null;
  signal?: AbortSignal;
}

function displayName(row: CsvRow): string | null {
  const parts = [row.raw.firstName, row.raw.lastName].filter(Boolean).join(" ");
  return parts || (row.raw.fullName ?? null);
}

function describeDuplicate(
  outcome: Extract<IngestOutcome, { kind: "duplicate" }>,
): string {
  switch (outcome.on) {
    case "email":
      return "A lead with this email address already exists in this workspace.";
    case "linkedin":
      return "A lead with this LinkedIn URL already exists in this workspace.";
    case "in_file":
      return "This prospect appears earlier in the same file.";
  }
}

/**
 * Runs the import to completion.
 *
 * @param importId An `imports` row in `pending` status holding `rawCsv` and a
 *   parsed {@link ImportSettings} in `mapping`.
 * @throws If the row is missing, already running, or has no file. Row-level
 *   problems never throw — they are reported.
 */
export async function runImport(
  data: ScopedDb,
  importId: string,
  options: RunImportOptions = {},
): Promise<ImportSummary> {
  const row = await data.imports.findById(importId);
  if (!row) throw new Error(`import ${importId} not found in this workspace`);
  if (row.status !== "pending") {
    throw new Error(`import ${importId} is ${row.status}, not pending`);
  }
  if (!row.rawCsv) {
    throw new Error(
      `import ${importId} has no stored file — it was already run, or the upload did not complete`,
    );
  }

  const settings = importSettingsSchema.parse(row.mapping);
  const verifier =
    options.verifier === undefined
      ? settings.verifyEmails
        ? defaultVerifier()
        : null
      : options.verifier;

  await data.imports.update(importId, { status: "processing" }, "import.start");

  const issues: ImportIssue[] = [];
  let issuesTruncated = false;
  const record = (issue: ImportIssue): void => {
    if (issues.length < MAX_STORED_ERRORS) issues.push(issue);
    else issuesTruncated = true;
  };

  let processed = 0;
  let created = 0;
  let duplicates = 0;
  let suppressedCount = 0;
  let errors = 0;
  /**
   * Not persisted to a column, unlike the others. These rows imported
   * successfully, so they belong in the report rather than in a tally the
   * progress screen would have to explain — and the report link already
   * appears whenever there is anything in it.
   */
  let possibleDuplicates = 0;

  const flushProgress = async (): Promise<void> => {
    await data.imports.update(
      importId,
      {
        processedCount: processed,
        createdCount: created,
        duplicateCount: duplicates,
        suppressedCount,
        errorCount: errors,
      },
      "import.progress",
    );
  };

  try {
    /** Rows that passed validation, awaiting the next database round trip. */
    let batch: { row: CsvRow; lead: NormalisedLead; warnings: RowIssue[] }[] = [];

    const flushBatch = async (): Promise<void> => {
      if (batch.length === 0) return;

      const outcomes = await ingestBatch(
        data,
        batch.map((entry) => entry.lead),
        {
          source: "csv",
          consentBasis: csvSource.consentBasis,
          verifier,
          ownerId: options.ownerId ?? null,
          extraTags: settings.tags,
          ...(options.signal ? { signal: options.signal } : {}),
        },
      );

      for (const [position, entry] of batch.entries()) {
        const outcome = outcomes[position];
        if (!outcome) continue;

        const name = displayName(entry.row);
        const email = entry.row.raw.email ?? null;

        switch (outcome.kind) {
          case "created":
            created += 1;
            // A row that imported *and* had a soft problem is still worth
            // reporting: the value was dropped, and silence would hide it.
            for (const warning of entry.warnings) {
              record({
                line: entry.row.line,
                kind: "warning",
                detail: warning.message,
                email,
                name,
              });
            }
            if (outcome.possibleDuplicate) {
              possibleDuplicates += 1;
              record({
                line: entry.row.line,
                kind: "possible_duplicate",
                detail:
                  "Imported. Another lead with the same name at the same company already exists — check whether this is the same person under a second address.",
                email,
                name,
              });
            }
            break;
          case "duplicate":
            duplicates += 1;
            record({
              line: entry.row.line,
              kind: "duplicate",
              detail: describeDuplicate(outcome),
              email,
              name,
            });
            break;
          case "suppressed":
            suppressedCount += 1;
            record({
              line: entry.row.line,
              kind: "suppressed",
              detail:
                "This address is on the suppression list — unsubscribed, bounced, or blocked — and was not imported.",
              email,
              name,
            });
            break;
          case "failed":
            errors += 1;
            record({
              line: entry.row.line,
              kind: "invalid",
              detail: outcome.issues.map((issue) => issue.message).join(" "),
              email,
              name,
            });
            break;
        }
      }

      batch = [];
      await flushProgress();
    };

    for (const csvRow of readCsvRows({
      csv: row.rawCsv,
      mapping: settings.columns,
      filename: row.filename,
      ...(settings.delimiter ? { delimiter: settings.delimiter } : {}),
    })) {
      if (options.signal?.aborted) throw new Error("import cancelled");

      processed += 1;
      const validated = normaliseRawLead(csvRow.raw, csvRow.issues);

      if (!validated.ok) {
        errors += 1;
        record({
          line: csvRow.line,
          kind: "invalid",
          detail: validated.issues.map((issue) => issue.message).join(" "),
          email: csvRow.raw.email ?? null,
          name: displayName(csvRow),
        });
        continue;
      }

      batch.push({
        row: csvRow,
        lead: validated.lead,
        warnings: validated.warnings,
      });
      if (batch.length >= CHUNK_SIZE) await flushBatch();
    }

    await flushBatch();

    const stored: StoredErrors = { issues, truncated: issuesTruncated };

    await data.imports.update(
      importId,
      {
        status: "completed",
        rowCount: processed,
        processedCount: processed,
        createdCount: created,
        duplicateCount: duplicates,
        suppressedCount,
        errorCount: errors,
        errors: stored,
        errorReportUrl: issues.length > 0 ? `/api/imports/${importId}/errors` : null,
        // §3.2: the file held a copy of every address in it. Once the run is
        // over there is no reason for that copy to exist, and leaving it would
        // put personal data somewhere a lead deletion does not reach.
        rawCsv: null,
      },
      "import.complete",
    );

    // After the row says `completed`, because the operator is sent to the grid
    // the moment it does and this is what decides whether that first page is
    // fast. See `refreshLeadStatistics` for the measurements.
    await refreshLeadStatistics();

    return {
      importId,
      rowCount: processed,
      createdCount: created,
      duplicateCount: duplicates,
      suppressedCount,
      errorCount: errors,
      possibleDuplicateCount: possibleDuplicates,
      status: "completed",
    };
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    const stored: StoredErrors = { issues, truncated: issuesTruncated };

    // A failed run keeps whatever it managed, says why, and still drops the
    // file — a half-finished import the operator can inspect beats a row that
    // claims nothing happened.
    await data.imports.update(
      importId,
      {
        status: "failed",
        rowCount: processed,
        processedCount: processed,
        createdCount: created,
        duplicateCount: duplicates,
        suppressedCount,
        errorCount: errors,
        errors: stored,
        errorReportUrl: issues.length > 0 ? `/api/imports/${importId}/errors` : null,
        rawCsv: null,
      },
      "import.fail",
    );

    return {
      importId,
      rowCount: processed,
      createdCount: created,
      duplicateCount: duplicates,
      suppressedCount,
      errorCount: errors,
      possibleDuplicateCount: possibleDuplicates,
      status: "failed",
      error: message,
    };
  }
}
