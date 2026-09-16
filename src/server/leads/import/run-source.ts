import { refreshLeadStatistics } from "@/server/db/queries/maintenance";
import type { ScopedDb } from "@/server/db/scoped";

import { ingestBatch, type IngestOutcome } from "../ingest";
import { getSource, prepareSearch, type InstalledSourceId } from "../sources/registry";
import type { RawLead } from "../sources/types";
import { normaliseRawLead, type NormalisedLead, type RowIssue } from "../validate";
import { defaultVerifier } from "../verification/registry";
import type { EmailVerifier } from "../verification/types";
import {
  MAX_STORED_ERRORS,
  type ImportIssue,
  type ImportSummary,
  type StoredErrors,
} from "./run";

/**
 * Runs a provider-backed {@link LeadSource} into the database — the same job
 * `run.ts` does for a CSV file, for the adapters that fetch instead of parse.
 *
 * It is a separate runner rather than a branch inside `runImport` because the
 * two differ in the one place that decides the shape of the code: a file exists
 * in full before the run starts, so `runImport` can hold it in `imports.rawCsv`
 * between preview and confirm, count its rows, and replay it. A provider search
 * cannot be replayed — the same query run twice costs twice and may answer
 * differently — so there is no preview step, no stored payload, and no total to
 * divide by until the last page has arrived.
 *
 * What the two share is everything after {@link RawLead}: normalisation, the
 * suppression check, dedupe, verification, insertion, and the per-row issue
 * report the operator downloads. That is §3.1's seam working as intended — this
 * file is 150 lines precisely because it does not re-implement any of it.
 *
 * The `imports` row is still the progress state, for the same reason as there:
 * a run that dies leaves a row that says so rather than a spinner that never
 * resolves.
 */

/**
 * Rows per database round trip.
 *
 * Smaller than the CSV runner's 200. A provider yields slowly — a network call
 * per page — so a large batch would mean long silences between progress
 * writes, and there is no row count to show progress against in the first place.
 */
const CHUNK_SIZE = 50;

export interface RunSourceImportOptions {
  /**
   * `undefined` uses the workspace default (`EMAIL_VERIFIER`); `null` skips
   * verification entirely and leaves every address `unverified`.
   */
  verifier?: EmailVerifier | null;
  ownerId?: string | null;
  /** Applied to every lead the run creates. */
  tags?: readonly string[];
  /** What the import is called in the UI. Defaults to the adapter's name. */
  label?: string;
  signal?: AbortSignal;
  /** Called after every chunk, for a CLI that prints as it goes. */
  onProgress?: (progress: { processed: number; created: number }) => void;
}

function displayName(raw: RawLead): string | null {
  const parts = [raw.firstName, raw.lastName].filter(Boolean).join(" ");
  return parts || (raw.fullName ?? null);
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
      return "The provider returned this prospect twice in the same run.";
  }
}

/**
 * Searches a provider and writes what it finds.
 *
 * @param params Untrusted. Parsed against the adapter's own schema by the
 *   registry before the adapter sees it — §0 rule 8.
 * @throws If the adapter is not configured, or the search itself fails. Row
 *   level problems never throw; they are reported like any import issue.
 */
export async function runSourceImport(
  data: ScopedDb,
  sourceId: Exclude<InstalledSourceId, "csv">,
  params: unknown,
  options: RunSourceImportOptions = {},
): Promise<ImportSummary> {
  const source = getSource(sourceId);
  const availability = source.availability();
  if (!availability.configured) {
    throw new Error(availability.reason ?? `${source.name} is not configured.`);
  }

  const prepared = prepareSearch(sourceId, params);
  // `undefined` means "whatever the workspace is configured for"; `null` means
  // "do not verify". Resolved once, here, so the decision is visible in one
  // place rather than re-derived per batch.
  const verifier = options.verifier === undefined ? defaultVerifier() : options.verifier;

  const row = await data.imports.insert(
    {
      // `filename` is not nullable and the grid shows it as the import's name.
      // A provider run has no file, so it gets a sentence instead of a lie.
      filename: options.label ?? `${source.name} search`,
      status: "processing",
      // Replayable in the sense that matters for a provider: it records what
      // was asked for, so a disappointing run can be diagnosed. It deliberately
      // is not the CSV runner's `ImportSettings` shape — there are no columns.
      mapping: {
        source: sourceId,
        params: prepared.params,
        tags: options.tags ?? [],
        verifier: verifier?.id ?? null,
      },
    },
    "import.start",
  );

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
  let possibleDuplicates = 0;

  const flushProgress = async (): Promise<void> => {
    await data.imports.update(
      row.id,
      {
        rowCount: processed,
        processedCount: processed,
        createdCount: created,
        duplicateCount: duplicates,
        suppressedCount,
        errorCount: errors,
      },
      "import.progress",
    );
    options.onProgress?.({ processed, created });
  };

  try {
    /**
     * The provider has no line numbers, so the position in the result stream
     * is the row's identity in the error report. It is what the operator can
     * actually count to when they read it.
     */
    let batch: {
      position: number;
      raw: RawLead;
      lead: NormalisedLead;
      warnings: RowIssue[];
    }[] = [];

    const flushBatch = async (): Promise<void> => {
      if (batch.length > 0) {
        const outcomes = await ingestBatch(
          data,
          batch.map((entry) => entry.lead),
          {
            source: sourceId,
            consentBasis: source.consentBasis,
            verifier,
            ownerId: options.ownerId ?? null,
            extraTags: options.tags ?? [],
            ...(options.signal ? { signal: options.signal } : {}),
          },
        );

        for (const [index, entry] of batch.entries()) {
          const outcome = outcomes[index];
          if (!outcome) continue;

          const name = displayName(entry.raw);
          const email = entry.raw.email ?? null;

          switch (outcome.kind) {
            case "created":
              created += 1;
              for (const warning of entry.warnings) {
                record({
                  line: entry.position,
                  kind: "warning",
                  detail: warning.message,
                  email,
                  name,
                });
              }
              if (outcome.possibleDuplicate) {
                possibleDuplicates += 1;
                record({
                  line: entry.position,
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
                line: entry.position,
                kind: "duplicate",
                detail: describeDuplicate(outcome),
                email,
                name,
              });
              break;
            case "suppressed":
              suppressedCount += 1;
              record({
                line: entry.position,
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
                line: entry.position,
                kind: "invalid",
                detail: outcome.issues.map((issue) => issue.message).join(" "),
                email,
                name,
              });
              break;
          }
        }
      }

      batch = [];
      await flushProgress();
    };

    for await (const raw of prepared.run({
      workspaceId: data.workspaceId,
      ...(options.signal ? { signal: options.signal } : {}),
    })) {
      if (options.signal?.aborted) throw new Error("import cancelled");

      processed += 1;
      const validated = normaliseRawLead(raw);

      if (!validated.ok) {
        errors += 1;
        record({
          line: processed,
          kind: "invalid",
          detail: validated.issues.map((issue) => issue.message).join(" "),
          email: raw.email ?? null,
          name: displayName(raw),
        });
        continue;
      }

      batch.push({
        position: processed,
        raw,
        lead: validated.lead,
        warnings: validated.warnings,
      });
      if (batch.length >= CHUNK_SIZE) await flushBatch();
    }

    await flushBatch();

    const stored: StoredErrors = { issues, truncated: issuesTruncated };

    await data.imports.update(
      row.id,
      {
        status: "completed",
        rowCount: processed,
        processedCount: processed,
        createdCount: created,
        duplicateCount: duplicates,
        suppressedCount,
        errorCount: errors,
        errors: stored,
        errorReportUrl: issues.length > 0 ? `/api/imports/${row.id}/errors` : null,
      },
      "import.complete",
    );

    await refreshLeadStatistics();

    return {
      importId: row.id,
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

    // A run that dies halfway keeps what it managed and says why. The leads it
    // already created are real leads — the provider was paid for them.
    await data.imports.update(
      row.id,
      {
        status: "failed",
        rowCount: processed,
        processedCount: processed,
        createdCount: created,
        duplicateCount: duplicates,
        suppressedCount,
        errorCount: errors,
        errors: stored,
        errorReportUrl: issues.length > 0 ? `/api/imports/${row.id}/errors` : null,
      },
      "import.fail",
    );

    return {
      importId: row.id,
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
