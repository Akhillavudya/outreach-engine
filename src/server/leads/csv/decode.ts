/**
 * Turns an uploaded file's bytes into text — the step before {@link parseCsv}.
 *
 * This exists because `File.text()` decodes as UTF-8 unconditionally, and the
 * files operators actually upload are not all UTF-8. Excel for Windows offers
 * "Unicode Text" and writes UTF-16LE; older exports from CRMs and mail tools
 * are windows-1252.
 *
 * The UTF-16 case is the one that bites, and it does not fail loudly. NUL is
 * valid UTF-8, so a UTF-16 file read as UTF-8 still parses: the delimiters
 * survive and the column count is right. Every header and cell simply carries a
 * NUL between each character, so `email` no longer auto-maps and any address
 * mapped by hand is rejected as malformed. The operator is told their export is
 * broken when the export was fine — the worst kind of error message.
 *
 * The parser cannot fix this and neither can a different parser: by the time
 * anything sees a `string` the damage is done. So the decision is made here,
 * once, on the bytes.
 */

/** What a file's bytes were read as. Surfaced so the UI can say so. */
export type CsvEncoding = "utf-8" | "utf-16le" | "utf-16be" | "windows-1252";

export interface DecodedCsv {
  text: string;
  encoding: CsvEncoding;
  /**
   * True when the encoding was guessed from content rather than declared by a
   * BOM. A guess is usually right and occasionally not, and the difference is
   * worth showing next to a preview of mangled names.
   */
  guessed: boolean;
}

/**
 * Byte-order marks, longest first so the UTF-8 mark is not shadowed.
 *
 * A BOM is the only *declaration* of encoding a CSV can carry, so when one is
 * present it is obeyed without further sniffing.
 */
const BOMS: { bytes: readonly number[]; encoding: CsvEncoding }[] = [
  { bytes: [0xef, 0xbb, 0xbf], encoding: "utf-8" },
  { bytes: [0xff, 0xfe], encoding: "utf-16le" },
  { bytes: [0xfe, 0xff], encoding: "utf-16be" },
];

function matchBom(bytes: Uint8Array): CsvEncoding | null {
  for (const { bytes: bom, encoding } of BOMS) {
    if (bytes.length < bom.length) continue;
    if (bom.every((byte, index) => bytes[index] === byte)) return encoding;
  }
  return null;
}

/** How many bytes to inspect when guessing. A header line is plenty. */
const SNIFF_BYTES = 4096;

/**
 * Share of sniffed bytes that must be NUL before UTF-16 is concluded.
 *
 * UTF-16 ASCII text is almost exactly half NUL bytes, so the true signal is
 * nowhere near this threshold. It sits low enough to survive a file of mostly
 * non-Latin text — where the high half of each pair is not zero — and high
 * enough that a stray NUL in an otherwise UTF-8 file does not reroute the whole
 * decode. Treating one NUL as decisive is tempting and wrong: it would misread
 * any file carrying incidental padding as UTF-16 and turn every character into
 * a CJK glyph.
 */
const UTF16_NUL_SHARE = 0.25;

/**
 * Detects BOM-less UTF-16 by looking for the NUL half of ASCII characters.
 *
 * A CSV is overwhelmingly ASCII — names, addresses, commas — and in UTF-16
 * every one of those characters is a byte pair with a zero in it. Which *half*
 * of the pair is zero is what separates LE from BE: UTF-16LE stores `A` as
 * `41 00`, so its NULs land on odd offsets.
 */
function sniffUtf16(bytes: Uint8Array): CsvEncoding | null {
  const limit = Math.min(bytes.length, SNIFF_BYTES);
  if (limit < 2) return null;

  let evenNulls = 0;
  let oddNulls = 0;

  for (let i = 0; i < limit; i += 1) {
    if (bytes[i] !== 0) continue;
    if (i % 2 === 0) evenNulls += 1;
    else oddNulls += 1;
  }

  if ((evenNulls + oddNulls) / limit < UTF16_NUL_SHARE) return null;
  if (evenNulls === oddNulls) return null;
  return oddNulls > evenNulls ? "utf-16le" : "utf-16be";
}

/**
 * Decodes CSV bytes, choosing the encoding rather than assuming one.
 *
 * The order is: BOM, then a UTF-16 sniff, then strict UTF-8, then
 * windows-1252 as the fallback. windows-1252 is last and never guessed *at* —
 * it is what remains when the bytes are definitely not valid UTF-8, and it can
 * decode any byte sequence, so it cannot fail. Being wrong there means a few
 * accented characters look odd; being wrong the other way means the whole file
 * is rejected.
 *
 * @returns The text with any BOM still attached — {@link parseCsv} strips the
 *   U+FEFF it decodes to, and stripping it in two places would be a
 *   coordination problem waiting to happen.
 */
export function decodeCsv(buffer: ArrayBuffer): DecodedCsv {
  const bytes = new Uint8Array(buffer);

  const declared = matchBom(bytes);
  if (declared) {
    return {
      text: new TextDecoder(declared).decode(bytes),
      encoding: declared,
      guessed: false,
    };
  }

  const sniffed = sniffUtf16(bytes);
  if (sniffed) {
    return {
      text: new TextDecoder(sniffed).decode(bytes),
      encoding: sniffed,
      guessed: true,
    };
  }

  try {
    // `fatal` is the whole point: a silent replacement character would let a
    // windows-1252 file through looking like a UTF-8 file with corrupt names.
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { text, encoding: "utf-8", guessed: false };
  } catch {
    return {
      text: new TextDecoder("windows-1252").decode(bytes),
      encoding: "windows-1252",
      guessed: true,
    };
  }
}

/** A sentence for the upload screen when the file was not plain UTF-8. */
export function describeEncoding(result: DecodedCsv): string | null {
  if (result.encoding === "utf-8") return null;
  const label =
    result.encoding === "windows-1252"
      ? "Windows-1252 (Latin-1)"
      : result.encoding.toUpperCase();
  return result.guessed
    ? `This file does not look like UTF-8, so it was read as ${label}. Check the sample rows below — if accented characters look wrong, re-export it as CSV UTF-8.`
    : `This file declares ${label}. It was read accordingly.`;
}
