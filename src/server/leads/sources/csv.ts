import { z } from "zod";

import { columnMappingSchema, mapRecord, type ColumnMapping } from "../csv/mapping";
import { parseCsv, type CsvDelimiter, type ParsedCsv } from "../csv/parse";
import { checkShape, type RowIssue } from "../validate";
import type { LeadSource, RawLead, SourceAvailability } from "./types";

/**
 * The CSV adapter — `PLAN.md` §3.1 calls it "the workhorse — everything can be
 * exported to CSV", and that is why it is the only adapter with no external
 * dependency, no key, and no rate limit. When a provider is unavailable or
 * unaffordable, this is the path that still works.
 *
 * Consent basis is `legitimate_interest`: the operator assembled the file and
 * is the one asserting a lawful basis for the contacts in it. §3.2 requires
 * *some* answer on every row, and inventing a stronger one (`consent`) on the
 * operator's behalf would put a claim in the audit trail that nobody made.
 */

export const csvSearchParamsSchema = z.object({
  /** The file's text. Held on `imports.rawCsv` between preview and confirm. */
  csv: z.string().min(1),
  mapping: columnMappingSchema,
  /** Recorded in `sourceDetail` as `filename:line`. */
  filename: z.string().min(1),
  delimiter: z.enum([",", ";", "\t", "|"]).optional(),
  limit: z.number().int().positive(),
});

export type CsvSearchParams = z.infer<typeof csvSearchParamsSchema>;

/**
 * One CSV row, richer than {@link RawLead}.
 *
 * The {@link LeadSource} interface yields bare `RawLead`s, which is right for a
 * provider API — there is no "line 42" in an Apollo response. A file has one,
 * and the Phase 2 Definition of Done ("Malformed rows are reported, never
 * silently dropped") depends on the error report naming it. So the importer
 * consumes {@link readCsvRows} directly and {@link csvSource} is the
 * interface-conforming façade over it.
 *
 * This is a deliberate specialisation, not a leak: everything downstream of
 * `raw` is adapter-agnostic, which is the seam §3.1 actually asks for.
 */
export interface CsvRow {
  /** Physical line in the file, 1-based, header included. */
  line: number;
  raw: RawLead;
  /** Shape problems found before mapping — wrong cell count, and so on. */
  issues: RowIssue[];
  /** The original cells, echoed into the error report so the row is legible. */
  cells: readonly string[];
}

export interface ReadCsvOptions {
  csv: string;
  mapping: ColumnMapping;
  filename: string;
  delimiter?: CsvDelimiter;
  /** Stops after this many records. The preview reads only the first few. */
  limit?: number;
}

/** Parses once, so a caller that needs both headers and rows does not re-parse. */
export function parseForImport(options: {
  csv: string;
  delimiter?: CsvDelimiter;
}): ParsedCsv {
  return parseCsv(options.csv, { delimiter: options.delimiter });
}

/**
 * Yields every data row with its line number, mapped and shape-checked.
 *
 * A generator rather than an array: a 100,000-row file is consumed a row at a
 * time by the import runner, which writes progress as it goes.
 */
export function* readCsvRows(options: ReadCsvOptions): Generator<CsvRow> {
  const parsed = parseForImport(options);
  const headerCount = parsed.headers.length;
  const limit = options.limit ?? Number.POSITIVE_INFINITY;

  let emitted = 0;
  for (const record of parsed.records) {
    if (emitted >= limit) return;
    emitted += 1;

    yield {
      line: record.line,
      raw: mapRecord(
        record,
        options.mapping,
        `${options.filename}:${record.line}`,
        parsed.headers,
      ),
      issues: checkShape(record.cells, headerCount),
      cells: record.cells,
    };
  }
}

export const csvSource: LeadSource<CsvSearchParams> = {
  id: "csv",
  name: "CSV file",
  description:
    "Import a spreadsheet you exported yourself. Map the columns once and the mapping is saved with the import.",
  consentBasis: "legitimate_interest",
  paramsSchema: csvSearchParamsSchema,

  availability(): SourceAvailability {
    return { configured: true };
  },

  async *search(params: CsvSearchParams): AsyncIterable<RawLead> {
    for (const row of readCsvRows(params)) yield row.raw;
  },
};
