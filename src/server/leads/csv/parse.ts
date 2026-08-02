/**
 * A CSV reader for operator-supplied files — `PLAN.md` §8 Phase 2.
 *
 * Written here rather than pulled from npm for one reason: the Definition of
 * Done says "Malformed rows are reported, never silently dropped." That
 * requires the parser to hand back the *physical line number* of every record
 * and to keep a ragged row intact so the validator can say "expected 7 columns,
 * got 5" — behaviour the popular parsers either drop, renumber after
 * multi-line quoted fields, or bury behind an error callback that fires out of
 * band. Owning ~150 lines is cheaper than working around that.
 *
 * Follows RFC 4180 with the leniencies real exports demand: a UTF-8 BOM,
 * CRLF / LF / CR line endings, `""` as an escaped quote, and a bare `"` inside
 * an unquoted field treated as data rather than a fatal error — Excel and
 * Salesforce both emit that, and rejecting the whole file over it would be
 * unhelpful when only the one row is odd.
 */

/** Delimiters sniffed from the header line, most-likely first on a tie. */
const CANDIDATE_DELIMITERS = [",", ";", "\t", "|"] as const;

export type CsvDelimiter = (typeof CANDIDATE_DELIMITERS)[number];

/**
 * Upper bounds. These are not tuning knobs — they are the difference between a
 * malformed upload being rejected and it exhausting the server's memory.
 */
export const CSV_LIMITS = {
  /** Bytes of raw file accepted. */
  maxBytes: 10 * 1024 * 1024,
  /** Data rows (header excluded). */
  maxRows: 100_000,
  /** Columns in the header. */
  maxColumns: 128,
} as const;

export interface CsvRecord {
  /**
   * 1-based physical line where this record *starts*.
   *
   * Physical, not ordinal: a quoted field containing newlines makes record 5
   * begin at line 9, and the operator opening the file in a spreadsheet needs
   * the number that matches what they see.
   */
  line: number;
  cells: string[];
}

export interface ParsedCsv {
  /** Header cells, trimmed. Empty headers are kept positionally as `""`. */
  headers: string[];
  records: CsvRecord[];
  delimiter: CsvDelimiter;
  /** True when parsing stopped at {@link CSV_LIMITS}.maxRows. */
  truncated: boolean;
}

/** A file that cannot be read at all, as opposed to a row that cannot be used. */
export class CsvParseError extends Error {
  constructor(
    message: string,
    readonly code:
      "empty" | "too_large" | "too_many_columns" | "no_header" | "unterminated_quote",
  ) {
    super(message);
    this.name = "CsvParseError";
  }
}

/**
 * Picks the delimiter by counting candidates outside quotes on the header line.
 *
 * Counting on the header alone is deliberate: it is the one line guaranteed to
 * be present, and a data row containing a semicolon in an address would
 * otherwise outvote the real comma delimiter.
 */
export function sniffDelimiter(text: string): CsvDelimiter {
  const newline = text.search(/\r|\n/);
  const header = newline === -1 ? text : text.slice(0, newline);

  let best: CsvDelimiter = ",";
  let bestCount = 0;

  for (const delimiter of CANDIDATE_DELIMITERS) {
    let count = 0;
    let inQuotes = false;
    for (let i = 0; i < header.length; i += 1) {
      const char = header[i];
      if (char === '"') inQuotes = !inQuotes;
      else if (!inQuotes && char === delimiter) count += 1;
    }
    if (count > bestCount) {
      best = delimiter;
      bestCount = count;
    }
  }

  return best;
}

/** Strips a UTF-8 byte-order mark, which otherwise corrupts the first header. */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** A record of one empty cell — what a blank line parses to. */
function isBlank(cells: string[]): boolean {
  return cells.length === 1 && cells[0] === "";
}

export interface ParseOptions {
  /** Overrides the sniffed delimiter, for when the operator knows better. */
  delimiter?: CsvDelimiter;
}

/**
 * Parses an entire CSV into memory.
 *
 * In-memory rather than streaming because {@link CSV_LIMITS}.maxBytes caps the
 * input at 10 MB, and the import flow needs two passes over the same file
 * (preview, then confirm) from two separate requests — a stream would have to
 * be re-opened anyway.
 *
 * @throws {CsvParseError} When the file cannot yield a header and at least the
 *   shape of a table. Individual bad *rows* never throw; they come back as
 *   records with the wrong cell count for the validator to report.
 */
export function parseCsv(input: string, options: ParseOptions = {}): ParsedCsv {
  const text = stripBom(input);

  if (text.trim().length === 0) {
    throw new CsvParseError("The file is empty.", "empty");
  }
  if (Buffer.byteLength(text, "utf8") > CSV_LIMITS.maxBytes) {
    throw new CsvParseError(
      `The file is larger than ${CSV_LIMITS.maxBytes / (1024 * 1024)} MB.`,
      "too_large",
    );
  }

  const delimiter = options.delimiter ?? sniffDelimiter(text);

  const records: CsvRecord[] = [];
  let cells: string[] = [];
  let field = "";
  let inQuotes = false;
  let line = 1;
  let recordLine = 1;
  let truncated = false;

  const endField = (): void => {
    cells.push(field);
    field = "";
  };

  const endRecord = (): void => {
    endField();
    // Blank lines carry no information and are not "dropped data" — a trailing
    // newline at end of file would otherwise become a phantom error row.
    if (!isBlank(cells)) records.push({ line: recordLine, cells });
    cells = [];
    recordLine = line;
  };

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];

    if (inQuotes) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        if (char === "\n") line += 1;
        field += char;
      }
      continue;
    }

    if (char === '"') {
      // A quote only opens a field at its start. Mid-field it is literal data.
      if (field.length === 0) inQuotes = true;
      else field += char;
      continue;
    }

    if (char === delimiter) {
      endField();
      continue;
    }

    if (char === "\r" || char === "\n") {
      // Consume CRLF as one terminator.
      if (char === "\r" && text[i + 1] === "\n") i += 1;
      line += 1;
      endRecord();
      // records[0] is the header, so maxRows is exceeded at maxRows + 1.
      if (records.length > CSV_LIMITS.maxRows) {
        truncated = true;
        break;
      }
      continue;
    }

    field += char;
  }

  if (inQuotes) {
    throw new CsvParseError(
      `Unclosed quote starting at line ${recordLine}. The file is not valid CSV.`,
      "unterminated_quote",
    );
  }

  // A final record with no trailing newline.
  if (!truncated && (field.length > 0 || cells.length > 0)) endRecord();

  const header = records.shift();
  if (!header) {
    throw new CsvParseError("The file has no header row.", "no_header");
  }
  if (header.cells.length > CSV_LIMITS.maxColumns) {
    throw new CsvParseError(
      `The header has ${header.cells.length} columns; the limit is ${CSV_LIMITS.maxColumns}.`,
      "too_many_columns",
    );
  }

  return {
    headers: header.cells.map((cell) => cell.trim()),
    records,
    delimiter,
    truncated,
  };
}

/** Quotes a value for output. Used by the error-report download. */
export function toCsvCell(value: string): string {
  return /["\r\n,]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

/** Renders a table as RFC 4180 CSV with CRLF terminators. */
export function toCsv(rows: readonly (readonly string[])[]): string {
  return rows.map((row) => row.map(toCsvCell).join(",")).join("\r\n");
}
