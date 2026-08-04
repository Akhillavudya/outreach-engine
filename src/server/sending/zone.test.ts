import { describe, expect, it } from "vitest";

import {
  daysBetween,
  isoWeekday,
  isValidTimeZone,
  localDate,
  minutesOfDay,
  zonedParts,
  zonedTimeToInstant,
} from "./zone";

const KOLKATA = "Asia/Kolkata";
const NEW_YORK = "America/New_York";

describe("zonedParts", () => {
  it("reads an instant in a half-hour-offset zone", () => {
    // 03:30 UTC is 09:00 in Kolkata (+05:30) — the case a whole-hour
    // assumption gets wrong.
    expect(zonedParts(new Date("2026-08-03T03:30:00Z"), KOLKATA)).toEqual({
      year: 2026,
      month: 8,
      day: 3,
      hour: 9,
      minute: 0,
      second: 0,
      weekday: 1,
    });
  });

  it("renders local midnight as hour 0, not 24", () => {
    expect(zonedParts(new Date("2026-08-02T18:30:00Z"), KOLKATA).hour).toBe(0);
  });
});

describe("isValidTimeZone", () => {
  it("accepts real zones and rejects invented ones", () => {
    expect(isValidTimeZone(KOLKATA)).toBe(true);
    expect(isValidTimeZone("UTC")).toBe(true);
    expect(isValidTimeZone("Mars/Olympus")).toBe(false);
    expect(isValidTimeZone("")).toBe(false);
  });
});

describe("localDate", () => {
  it("uses the zone's calendar day, not UTC's", () => {
    // 20:00 in New York on the 3rd is already the 4th in UTC.
    const instant = new Date("2026-08-04T00:00:00Z");
    expect(localDate(instant, NEW_YORK)).toBe("2026-08-03");
    expect(localDate(instant, "UTC")).toBe("2026-08-04");
  });

  it("pads to YYYY-MM-DD", () => {
    expect(localDate(new Date("2026-01-05T12:00:00Z"), "UTC")).toBe("2026-01-05");
  });
});

describe("minutesOfDay / isoWeekday", () => {
  it("counts minutes from local midnight", () => {
    expect(minutesOfDay(new Date("2026-08-03T03:30:00Z"), KOLKATA)).toBe(9 * 60);
  });

  it("uses ISO weekday numbering with Monday as 1", () => {
    // 2026-08-03 is a Monday.
    expect(isoWeekday(new Date("2026-08-03T12:00:00Z"), "UTC")).toBe(1);
    expect(isoWeekday(new Date("2026-08-09T12:00:00Z"), "UTC")).toBe(7);
  });

  it("reads the weekday in the zone, not in UTC", () => {
    // Sunday 23:00 in New York is already Monday in UTC.
    const instant = new Date("2026-08-03T03:00:00Z");
    expect(isoWeekday(instant, NEW_YORK)).toBe(7);
    expect(isoWeekday(instant, "UTC")).toBe(1);
  });
});

describe("zonedTimeToInstant", () => {
  it("resolves a wall-clock time to the right instant", () => {
    const instant = zonedTimeToInstant(KOLKATA, {
      year: 2026,
      month: 8,
      day: 3,
      minutes: 9 * 60,
    });
    expect(instant.toISOString()).toBe("2026-08-03T03:30:00.000Z");
  });

  it("round-trips through zonedParts", () => {
    for (const zone of [KOLKATA, NEW_YORK, "UTC", "Europe/London"]) {
      const instant = zonedTimeToInstant(zone, {
        year: 2026,
        month: 11,
        day: 15,
        minutes: 14 * 60 + 30,
      });
      const parts = zonedParts(instant, zone);
      expect(parts.hour * 60 + parts.minute).toBe(14 * 60 + 30);
      expect(parts.day).toBe(15);
    }
  });

  it("handles a wall-clock time on the far side of a DST change", () => {
    // US DST ended 2026-11-01. 09:00 on the 2nd is EST (-05:00).
    const instant = zonedTimeToInstant(NEW_YORK, {
      year: 2026,
      month: 11,
      day: 2,
      minutes: 9 * 60,
    });
    expect(instant.toISOString()).toBe("2026-11-02T14:00:00.000Z");
  });

  it("handles a wall-clock time before a DST change", () => {
    // 09:00 on 2026-10-30 is still EDT (-04:00).
    const instant = zonedTimeToInstant(NEW_YORK, {
      year: 2026,
      month: 10,
      day: 30,
      minutes: 9 * 60,
    });
    expect(instant.toISOString()).toBe("2026-10-30T13:00:00.000Z");
  });
});

describe("daysBetween", () => {
  it("counts calendar days, not 24-hour spans", () => {
    // 23:00 to 01:00 the next day is two hours but one calendar day.
    const from = new Date("2026-08-03T23:00:00Z");
    const to = new Date("2026-08-04T01:00:00Z");
    expect(daysBetween(from, to, "UTC")).toBe(1);
  });

  it("returns zero within one local day", () => {
    expect(
      daysBetween(
        new Date("2026-08-03T00:10:00Z"),
        new Date("2026-08-03T23:50:00Z"),
        "UTC",
      ),
    ).toBe(0);
  });

  it("never goes negative when the clock moves backwards", () => {
    expect(
      daysBetween(
        new Date("2026-08-10T00:00:00Z"),
        new Date("2026-08-03T00:00:00Z"),
        "UTC",
      ),
    ).toBe(0);
  });

  it("is unaffected by a DST transition in between", () => {
    expect(
      daysBetween(
        new Date("2026-10-30T13:00:00Z"),
        new Date("2026-11-06T14:00:00Z"),
        NEW_YORK,
      ),
    ).toBe(7);
  });
});
