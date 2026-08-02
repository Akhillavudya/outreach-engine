import { randomFillSync } from "node:crypto";

/**
 * UUID version 7 — a 128-bit id whose leading 48 bits are a Unix millisecond
 * timestamp, so ids sort chronologically.
 *
 * `PLAN.md` §4 specifies uuid v7 for every primary key. Postgres 16 has no
 * `uuidv7()` function (it arrives in 18), so ids are generated in the
 * application via Drizzle's `$defaultFn`.
 *
 * Why it matters: a random uuid v4 primary key scatters inserts across the
 * whole B-tree, so every insert dirties a different page. A time-ordered key
 * appends to the right-hand edge instead. On the tables that grow without
 * bound here — `messages`, `emailEvents`, `activities` — that is the
 * difference between an index that stays hot and one that does not.
 *
 * Layout (RFC 9562 §5.7):
 *
 *   0                   1                   2                   3
 *   |unix_ts_ms (48 bits)                   |ver|rand_a |var|rand_b …
 */

/** Milliseconds of the last id issued, used to keep ids monotonic. */
let lastMs = -1;
/** 12-bit sub-millisecond counter, incremented for ids issued in the same ms. */
let counter = 0;

const MAX_COUNTER = 0xfff;
/**
 * Ceiling for a freshly seeded counter. Seeding below the 12-bit maximum
 * leaves room to increment within the millisecond instead of rolling forward.
 */
const SEED_MASK = 0x7ff;

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < 16; i += 1) {
    if (i === 4 || i === 6 || i === 8 || i === 10) out += "-";
    out += HEX[bytes[i] ?? 0];
  }
  return out;
}

/**
 * Generates a UUID v7.
 *
 * Ids are strictly increasing within a process, even when the system clock
 * jumps backwards or more than 4096 ids are issued in one millisecond — in
 * both cases the generator borrows from the next millisecond rather than emit
 * an id that sorts before its predecessor.
 *
 * @param nowMs Millisecond timestamp to embed. Defaults to the current time;
 *   pass an explicit value only in tests.
 */
export function uuidv7(nowMs: number = Date.now()): string {
  const bytes = new Uint8Array(16);
  randomFillSync(bytes);

  let ms: number;
  if (nowMs > lastMs) {
    ms = nowMs;
    lastMs = nowMs;
    counter = (((bytes[6] ?? 0) << 8) | (bytes[7] ?? 0)) & SEED_MASK;
  } else {
    // Same millisecond, or the clock moved backwards. Either way, stay on the
    // last millisecond we issued and advance the counter.
    counter += 1;
    if (counter > MAX_COUNTER) {
      lastMs += 1;
      counter = 0;
    }
    ms = lastMs;
  }

  // 48-bit big-endian timestamp. Bitwise ops coerce to int32, which truncates
  // the fractional part of each division for us.
  bytes[0] = (ms / 2 ** 40) & 0xff;
  bytes[1] = (ms / 2 ** 32) & 0xff;
  bytes[2] = (ms / 2 ** 24) & 0xff;
  bytes[3] = (ms / 2 ** 16) & 0xff;
  bytes[4] = (ms / 2 ** 8) & 0xff;
  bytes[5] = ms & 0xff;

  // Version 7 in the high nibble, top 4 bits of the counter in the low nibble.
  bytes[6] = 0x70 | ((counter >>> 8) & 0x0f);
  bytes[7] = counter & 0xff;
  // Variant 0b10 in the top two bits; the remaining 62 bits stay random.
  bytes[8] = 0x80 | ((bytes[8] ?? 0) & 0x3f);

  return toHex(bytes);
}

/**
 * Reads the embedded millisecond timestamp back out of a v7 id.
 *
 * Useful for asserting ordering in tests and for debugging: an id tells you
 * when its row was created without reading `createdAt`.
 *
 * @throws If the string is not a UUID v7.
 */
export function uuidv7Timestamp(id: string): number {
  const hex = id.replace(/-/g, "");
  if (!/^[0-9a-f]{32}$/.test(hex) || hex[12] !== "7") {
    throw new Error(`not a uuid v7: ${id}`);
  }
  return Number.parseInt(hex.slice(0, 12), 16);
}

/** Test seam: resets the monotonic state so a test can pin the clock. */
export function resetUuidv7State(): void {
  lastMs = -1;
  counter = 0;
}
