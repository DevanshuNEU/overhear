// Time-zone math for schedule checks. Open Dental returns "2026-12-19 10:20:00 -08:00": a wall time plus the
// server's own offset. The practice has its own IANA zone, and the two can disagree. This module turns both into
// facts: the instant, the practice's offset at that instant, whether the two offsets agree, and how many instants a
// practice wall time maps to (1 normally, 2 in the fall-back hour, 0 in the spring-forward gap).
// It is pure: Date.UTC and the engine's wallClock (Intl with a named locale) only, never the clock.
import { wallClock } from "./spoken";

export interface WallTime {
  y: number;
  m: number;
  d: number;
  h: number;
  mi: number;
  s: number;
}

export interface OdTime {
  /** The wall time exactly as Open Dental wrote it. */
  wall: WallTime;
  /** The offset Open Dental wrote, in minutes east of UTC. */
  offsetMinutes: number;
  /** The instant that wall time and offset name, in ms since the epoch. */
  epochMs: number;
}

export type OdTimeError = { error: "malformed" | "out_of_range"; input: string };

const OD_TIME = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2}):(\d{2})$/;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

function daysIn(y: number, m: number): number {
  if (m === 2) return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28;
  return [4, 6, 9, 11].includes(m) ? 30 : 31;
}

/** A wall time read as if it were UTC. Subtract an offset to get the real instant. */
function naiveMs(w: WallTime): number {
  return Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi, w.s);
}

/** Strict parse of "yyyy-MM-dd HH:mm:ss +HH:mm". Anything else (Z, a T separator, no offset, 24:00, Feb 30, a year before 1900) is an error. */
export function parseOdTime(input: string): OdTime | OdTimeError {
  const m = typeof input === "string" ? OD_TIME.exec(input) : null;
  if (!m) return { error: "malformed", input: String(input) };
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  const [oh, om] = [Number(m[8]), Number(m[9])];
  // Date.UTC maps years 0 to 99 onto 1900 to 1999, and Open Dental writes 0001-01-01 for an empty time.
  if (y < 1900 || mo < 1 || mo > 12 || d < 1 || d > daysIn(y, mo) || h > 23 || mi > 59 || s > 59 || oh > 14 || om > 59) {
    return { error: "out_of_range", input };
  }
  const offsetMinutes = (m[7] === "-" ? -1 : 1) * (oh * 60 + om);
  const wall = { y, m: mo, d, h, mi, s };
  return { wall, offsetMinutes, epochMs: naiveMs(wall) - offsetMinutes * MINUTE };
}

export function isOdTimeError(r: OdTime | OdTimeError): r is OdTimeError {
  return "error" in r;
}

/** The zone's UTC offset at an instant, in minutes east of UTC, or null when the zone is not one Intl knows. */
export function practiceOffsetAt(zone: string, epochMs: number): number | null {
  if (!Number.isFinite(epochMs)) return null;
  const minuteMs = epochMs - (((epochMs % MINUTE) + MINUTE) % MINUTE);
  const w = wallClock(minuteMs, zone);
  if (!w) return null;
  return (Date.UTC(w.y, w.m - 1, w.d, w.hh, w.mm) - minuteMs) / MINUTE;
}

export interface OffsetCheck {
  agrees: boolean;
  /** The offset Open Dental wrote. */
  serverOffsetMinutes: number;
  /** The practice zone's offset at that instant; null when the zone is unknown. */
  practiceOffsetMinutes: number | null;
}

/**
 * Does Open Dental's offset match the practice zone at that instant? A mismatch is reported, never corrected:
 * the caller decides what it means. An unknown zone does not agree.
 */
export function offsetAgrees(zone: string, od: OdTime): OffsetCheck {
  const practiceOffsetMinutes = practiceOffsetAt(zone, od.epochMs);
  return {
    agrees: practiceOffsetMinutes === od.offsetMinutes,
    serverOffsetMinutes: od.offsetMinutes,
    practiceOffsetMinutes,
  };
}

/**
 * Every instant a practice wall time maps to, earliest first: one normally, two in the fall-back hour, none in the
 * spring-forward gap, and none for an unknown zone.
 */
export function wallToInstants(zone: string, wall: WallTime): number[] {
  const naive = naiveMs(wall);
  const offsets = new Set<number>();
  for (const probe of [naive - DAY, naive + DAY]) {
    const o = practiceOffsetAt(zone, probe);
    if (o === null) return [];
    offsets.add(o);
  }
  const found = new Set<number>();
  for (const o of offsets) {
    const candidate = naive - o * MINUTE;
    if (practiceOffsetAt(zone, candidate) === o) found.add(candidate);
  }
  return [...found].sort((a, b) => a - b);
}

/** Do two instants fall in the same minute of practice wall time? False when the zone is unknown. */
export function sameMinute(zone: string, aMs: number, bMs: number): boolean {
  const a = Number.isFinite(aMs) ? wallClock(aMs, zone) : null;
  const b = Number.isFinite(bMs) ? wallClock(bMs, zone) : null;
  return !!a && !!b && a.y === b.y && a.m === b.m && a.d === b.d && a.hh === b.hh && a.mm === b.mm;
}
