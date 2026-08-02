import { describe, expect, it } from "vitest";

import { CsvParseError, parseCsv, sniffDelimiter, toCsv } from "./parse";

/**
 * The parser is the foundation of Phase 2's Definition of Done — "Malformed
 * rows are reported, never silently dropped" — so these tests are mostly about
 * what happens to *bad* input, not good input.
 */

describe("delimiter sniffing", () => {
  it("picks the delimiter the header actually uses", () => {
    expect(sniffDelimiter("a,b,c\n1,2,3")).toBe(",");
    expect(sniffDelimiter("a;b;c\n1;2;3")).toBe(";");
    expect(sniffDelimiter("a\tb\tc")).toBe("\t");
    expect(sniffDelimiter("a|b|c")).toBe("|");
  });

  it("ignores delimiters inside quoted headers", () => {
    // The semicolon is inside quotes; the two commas outside it win.
    expect(sniffDelimiter('"a;b;c;d",x,y')).toBe(",");
  });

  it("defaults to a comma for a single-column file", () => {
    expect(sniffDelimiter("email\na@b.com")).toBe(",");
  });
});

describe("parseCsv", () => {
  it("reads a plain file", () => {
    const parsed = parseCsv("first,last\nJane,Doe\nJohn,Roe\n");
    expect(parsed.headers).toEqual(["first", "last"]);
    expect(parsed.records).toHaveLength(2);
    expect(parsed.records[0]?.cells).toEqual(["Jane", "Doe"]);
  });

  it("strips a UTF-8 BOM so the first header is not corrupted", () => {
    const parsed = parseCsv("﻿email,name\na@b.com,Jane");
    expect(parsed.headers[0]).toBe("email");
  });

  it("handles CRLF, LF and CR line endings", () => {
    expect(parseCsv("a,b\r\n1,2\r\n").records).toHaveLength(1);
    expect(parseCsv("a,b\n1,2\n").records).toHaveLength(1);
    expect(parseCsv("a,b\r1,2\r").records).toHaveLength(1);
  });

  it("keeps delimiters and newlines inside quoted fields", () => {
    const parsed = parseCsv('name,notes\n"Doe, Jane","line one\nline two"');
    expect(parsed.records[0]?.cells).toEqual(["Doe, Jane", "line one\nline two"]);
  });

  it("unescapes doubled quotes", () => {
    const parsed = parseCsv('a\n"she said ""hi"""');
    expect(parsed.records[0]?.cells[0]).toBe('she said "hi"');
  });

  it("reports the physical line, counting newlines inside quoted fields", () => {
    // Record 1 spans lines 2-3, so record 2 begins at line 4.
    const parsed = parseCsv('a,b\n"multi\nline",x\nsecond,y');
    expect(parsed.records[0]?.line).toBe(2);
    expect(parsed.records[1]?.line).toBe(4);
  });

  it("treats a bare quote mid-field as data rather than failing the file", () => {
    // Excel and Salesforce both emit this; rejecting the file would be unhelpful.
    const parsed = parseCsv('a,b\n5" pipe,x');
    expect(parsed.records[0]?.cells).toEqual(['5" pipe', "x"]);
  });

  it("skips blank lines without inventing empty rows", () => {
    const parsed = parseCsv("a,b\n1,2\n\n\n3,4\n");
    expect(parsed.records).toHaveLength(2);
  });

  it("preserves a ragged row instead of padding or dropping it", () => {
    // The validator's job is to report this; the parser must not hide it.
    const parsed = parseCsv("a,b,c\n1,2\n1,2,3,4");
    expect(parsed.records[0]?.cells).toHaveLength(2);
    expect(parsed.records[1]?.cells).toHaveLength(4);
  });

  it("reads a final record with no trailing newline", () => {
    const parsed = parseCsv("a,b\n1,2");
    expect(parsed.records).toHaveLength(1);
  });

  it("keeps an empty trailing cell", () => {
    const parsed = parseCsv("a,b\n1,");
    expect(parsed.records[0]?.cells).toEqual(["1", ""]);
  });

  describe("rejects files it cannot read at all", () => {
    it("an empty file", () => {
      expect(() => parseCsv("   \n  ")).toThrow(CsvParseError);
    });

    it("an unterminated quote", () => {
      const error = (() => {
        try {
          parseCsv('a,b\n"never closed,x');
          return null;
        } catch (cause) {
          return cause;
        }
      })();
      expect(error).toBeInstanceOf(CsvParseError);
      expect((error as CsvParseError).code).toBe("unterminated_quote");
    });

    it("a header alone is a valid file with no rows", () => {
      const parsed = parseCsv("email,name");
      expect(parsed.headers).toEqual(["email", "name"]);
      expect(parsed.records).toEqual([]);
    });
  });
});

describe("toCsv", () => {
  it("quotes only what needs quoting", () => {
    expect(toCsv([["plain", "with,comma", 'with"quote', "with\nnewline"]])).toBe(
      'plain,"with,comma","with""quote","with\nnewline"',
    );
  });
});
