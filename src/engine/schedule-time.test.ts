// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  isOdTimeError,
  offsetAgrees,
  parseOdTime,
  practiceOffsetAt,
  sameMinute,
  wallToInstants,
  type OdTime,
  type WallTime,
} from "./schedule-time";

const LA = "America/Los_Angeles";
const NY = "America/New_York";

function od(s: string): OdTime {
  const r = parseOdTime(s);
  if (isOdTimeError(r)) throw new Error(`bad fixture ${s}`);
  return r;
}

const wall = (y: number, m: number, d: number, h: number, mi = 0, s = 0): WallTime => ({ y, m, d, h, mi, s });
const iso = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`;

describe("parseOdTime", () => {
  it("reads the wall time, the offset and the instant", () => {
    const r = od("2026-12-19 10:20:00 -08:00");
    expect(r.wall).toEqual(wall(2026, 12, 19, 10, 20, 0));
    expect(r.offsetMinutes).toBe(-480);
    expect(iso(r.epochMs)).toBe("2026-12-19T18:20:00Z");
  });

  it("reads a positive half-hour offset", () => {
    const r = od("2026-12-19 10:20:00 +05:30");
    expect(r.offsetMinutes).toBe(330);
    expect(iso(r.epochMs)).toBe("2026-12-19T04:50:00Z");
  });

  it("reads July at -07:00", () => {
    const r = od("2027-07-15 09:00:00 -07:00");
    expect(r.offsetMinutes).toBe(-420);
    expect(iso(r.epochMs)).toBe("2027-07-15T16:00:00Z");
  });

  it.each([
    ["no offset", "2026-12-19 10:20:00"],
    ["Z", "2026-12-19 10:20:00Z"],
    ["Z after a space", "2026-12-19 10:20:00 Z"],
    ["ISO T separator", "2026-12-19T10:20:00 -08:00"],
    ["ISO with offset and T", "2026-12-19T10:20:00-08:00"],
    ["offset without a colon", "2026-12-19 10:20:00 -0800"],
    ["no seconds", "2026-12-19 10:20 -08:00"],
    ["fractional seconds", "2026-12-19 10:20:00.5 -08:00"],
    ["empty", ""],
    ["trailing space", "2026-12-19 10:20:00 -08:00 "],
  ])("rejects %s as malformed", (_name, s) => {
    expect(parseOdTime(s)).toEqual({ error: "malformed", input: s });
  });

  it.each([
    ["24:00", "2026-12-19 24:00:00 -08:00"],
    ["Feb 30", "2027-02-30 10:00:00 -08:00"],
    ["Feb 29 in a common year", "2027-02-29 10:00:00 -08:00"],
    ["month 13", "2026-13-01 10:00:00 -08:00"],
    ["day 0", "2026-12-00 10:00:00 -08:00"],
    ["minute 60", "2026-12-19 10:60:00 -08:00"],
    ["second 60", "2026-12-19 10:20:60 -08:00"],
    ["offset hour 15", "2026-12-19 10:20:00 +15:00"],
    ["offset minute 60", "2026-12-19 10:20:00 +05:60"],
    ["Open Dental empty year 0001", "0001-01-01 00:00:00 -08:00"],
    ["a year before 1900", "1899-12-31 23:59:59 -08:00"],
  ])("rejects %s as out of range", (_name, s) => {
    expect(parseOdTime(s)).toEqual({ error: "out_of_range", input: s });
  });

  it("accepts Feb 29 in a leap year", () => {
    expect(isOdTimeError(parseOdTime("2028-02-29 10:00:00 -08:00"))).toBe(false);
  });
});

describe("practiceOffsetAt", () => {
  it("is -480 in Pacific winter and -420 in Pacific summer", () => {
    expect(practiceOffsetAt(LA, Date.UTC(2026, 11, 19, 18, 20))).toBe(-480);
    expect(practiceOffsetAt(LA, Date.UTC(2027, 6, 15, 16, 0))).toBe(-420);
  });

  it("differs between Pacific and Eastern for the same instant", () => {
    const t = Date.UTC(2026, 11, 19, 18, 20);
    expect(practiceOffsetAt(LA, t)).toBe(-480);
    expect(practiceOffsetAt(NY, t)).toBe(-300);
  });

  it("handles a half-hour zone with no DST", () => {
    expect(practiceOffsetAt("Asia/Kolkata", Date.UTC(2026, 11, 19))).toBe(330);
    expect(practiceOffsetAt("Asia/Kolkata", Date.UTC(2027, 6, 19))).toBe(330);
  });

  it("flips at the spring-forward instant", () => {
    // 2027-03-14 10:00Z is 03:00 PDT, the first instant after the gap.
    expect(practiceOffsetAt(LA, Date.UTC(2027, 2, 14, 9, 59))).toBe(-480);
    expect(practiceOffsetAt(LA, Date.UTC(2027, 2, 14, 10, 0))).toBe(-420);
  });

  it("follows Southern hemisphere DST", () => {
    expect(practiceOffsetAt("Australia/Sydney", Date.UTC(2027, 0, 15))).toBe(660);
    expect(practiceOffsetAt("Australia/Sydney", Date.UTC(2027, 6, 15))).toBe(600);
  });

  it("is null for an unknown zone or a non-finite instant", () => {
    expect(practiceOffsetAt("Not/AZone", 0)).toBeNull();
    expect(practiceOffsetAt(LA, Number.NaN)).toBeNull();
  });

  it("works for instants before 1970", () => {
    expect(practiceOffsetAt(NY, Date.UTC(1969, 6, 20))).toBe(-240);
  });
});

describe("offsetAgrees", () => {
  it("agrees when the server offset is the zone's offset", () => {
    expect(offsetAgrees(LA, od("2026-12-19 10:20:00 -08:00"))).toEqual({
      agrees: true,
      serverOffsetMinutes: -480,
      practiceOffsetMinutes: -480,
    });
  });

  it("agrees in July at -07:00", () => {
    expect(offsetAgrees(LA, od("2027-07-15 09:00:00 -07:00")).agrees).toBe(true);
  });

  it("reports a mismatch when the server says -08:00 and the practice is Eastern", () => {
    expect(offsetAgrees(NY, od("2026-12-19 10:20:00 -08:00"))).toEqual({
      agrees: false,
      serverOffsetMinutes: -480,
      practiceOffsetMinutes: -300,
    });
  });

  it("reports a mismatch when a summer value carries the winter offset", () => {
    expect(offsetAgrees(LA, od("2027-07-15 09:00:00 -08:00")).agrees).toBe(false);
  });

  it("agrees for Asia/Kolkata at +05:30", () => {
    expect(offsetAgrees("Asia/Kolkata", od("2026-12-19 10:20:00 +05:30")).agrees).toBe(true);
  });

  it("does not agree for an unknown zone, and says why", () => {
    expect(offsetAgrees("Not/AZone", od("2026-12-19 10:20:00 -08:00"))).toEqual({
      agrees: false,
      serverOffsetMinutes: -480,
      practiceOffsetMinutes: null,
    });
  });
});

describe("wallToInstants", () => {
  it("gives one instant for an ordinary wall time", () => {
    const r = wallToInstants(LA, wall(2026, 12, 19, 10, 20));
    expect(r.map(iso)).toEqual(["2026-12-19T18:20:00Z"]);
  });

  it("gives one instant for July at -07:00", () => {
    expect(wallToInstants(LA, wall(2027, 7, 15, 9)).map(iso)).toEqual(["2027-07-15T16:00:00Z"]);
  });

  it("gives none for 02:30 in the Pacific spring-forward gap on 2027-03-14", () => {
    expect(wallToInstants(LA, wall(2027, 3, 14, 2, 30))).toEqual([]);
  });

  it("gives none for 02:30 in the Eastern spring-forward gap on 2027-03-14", () => {
    expect(wallToInstants(NY, wall(2027, 3, 14, 2, 30))).toEqual([]);
  });

  it("gives none at 02:00 and one at 03:00 and at 01:59 around the gap", () => {
    expect(wallToInstants(LA, wall(2027, 3, 14, 2, 0))).toEqual([]);
    expect(wallToInstants(LA, wall(2027, 3, 14, 1, 59))).toHaveLength(1);
    expect(wallToInstants(LA, wall(2027, 3, 14, 3, 0)).map(iso)).toEqual(["2027-03-14T10:00:00Z"]);
  });

  it("gives two instants for 01:30 in the Pacific fall-back hour on 2027-11-07", () => {
    expect(wallToInstants(LA, wall(2027, 11, 7, 1, 30)).map(iso)).toEqual(["2027-11-07T08:30:00Z", "2027-11-07T09:30:00Z"]);
  });

  it("gives two instants for 01:30 in the Eastern fall-back hour on 2027-11-07", () => {
    expect(wallToInstants(NY, wall(2027, 11, 7, 1, 30)).map(iso)).toEqual(["2027-11-07T05:30:00Z", "2027-11-07T06:30:00Z"]);
  });

  it("gives one instant just outside the repeated hour", () => {
    expect(wallToInstants(LA, wall(2027, 11, 7, 0, 59))).toHaveLength(1);
    expect(wallToInstants(LA, wall(2027, 11, 7, 2, 0)).map(iso)).toEqual(["2027-11-07T10:00:00Z"]);
  });

  it("gives the same wall time different instants in Pacific and Eastern", () => {
    const w = wall(2026, 12, 19, 10, 20);
    expect(wallToInstants(NY, w).map(iso)).toEqual(["2026-12-19T15:20:00Z"]);
    expect(wallToInstants(LA, w).map(iso)).toEqual(["2026-12-19T18:20:00Z"]);
  });

  it("handles a half-hour zone", () => {
    expect(wallToInstants("Asia/Kolkata", wall(2026, 12, 19, 10, 20)).map(iso)).toEqual(["2026-12-19T04:50:00Z"]);
  });

  it("crosses midnight cleanly", () => {
    expect(wallToInstants(LA, wall(2026, 12, 19, 23, 59, 59)).map(iso)).toEqual(["2026-12-20T07:59:59Z"]);
    expect(wallToInstants(LA, wall(2026, 12, 20, 0, 0)).map(iso)).toEqual(["2026-12-20T08:00:00Z"]);
  });

  it("follows Sydney: a gap in October and a repeat in April", () => {
    // 2027-10-03 at 02:00 AEST jumps to 03:00 AEDT. 2027-04-04 at 03:00 AEDT falls back to 02:00 AEST.
    expect(wallToInstants("Australia/Sydney", wall(2027, 10, 3, 2, 30))).toEqual([]);
    expect(wallToInstants("Australia/Sydney", wall(2027, 4, 4, 2, 30))).toHaveLength(2);
    expect(wallToInstants("Australia/Sydney", wall(2027, 7, 15, 9))).toHaveLength(1);
  });

  it("gives none for an unknown zone", () => {
    expect(wallToInstants("Not/AZone", wall(2026, 12, 19, 10))).toEqual([]);
  });

  it("agrees with parseOdTime: the wall time and offset are one of the practice's instants", () => {
    const r = od("2027-11-07 01:30:00 -07:00");
    expect(wallToInstants(LA, r.wall)).toContain(r.epochMs);
    const later = od("2027-11-07 01:30:00 -08:00");
    expect(wallToInstants(LA, later.wall)).toContain(later.epochMs);
  });
});

describe("sameMinute", () => {
  it("is true for two instants in one practice minute, whatever the seconds", () => {
    const a = Date.UTC(2026, 11, 19, 18, 20, 5);
    const b = Date.UTC(2026, 11, 19, 18, 20, 55);
    expect(sameMinute(LA, a, b)).toBe(true);
  });

  it("is false one minute apart", () => {
    expect(sameMinute(LA, Date.UTC(2026, 11, 19, 18, 20), Date.UTC(2026, 11, 19, 18, 21))).toBe(false);
  });

  it("compares a promised practice time with a schedule time", () => {
    const promised = wallToInstants(NY, wall(2026, 12, 19, 13, 20))[0];
    expect(sameMinute(NY, promised, od("2026-12-19 10:20:00 -08:00").epochMs)).toBe(true);
    expect(sameMinute(NY, promised, od("2026-12-19 13:20:00 -08:00").epochMs)).toBe(false);
  });

  it("treats the two fall-back instants as the same wall minute", () => {
    const [first, second] = wallToInstants(LA, wall(2027, 11, 7, 1, 30));
    expect(sameMinute(LA, first, second)).toBe(true);
  });

  it("is false for an unknown zone or a non-finite instant", () => {
    expect(sameMinute("Not/AZone", 0, 0)).toBe(false);
    expect(sameMinute(LA, Number.NaN, 0)).toBe(false);
  });
});
