// Pure rules for turning an Open Dental answer into a ScheduleRead. No network, no clock, no files.
// Every rule fails toward "can't tell": a time, status or number we do not recognise never becomes a guess.
import type { Active, HistoryRead, CouldNotReadReason, CouldNotReadRead, FoundRead, AbsentRead, Provider, ScheduleError, ScheduleRead } from "../types";

/** The format string we always send, so every time carries its UTC offset. */
export const OD_TIME_FORMAT = "yyyy-MM-dd HH:mm:ss zzz";

const TIME = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2}):(\d{2})$/;

export type OdTime = { local: string; offsetMinutes: number; epochMs: number; year: number };

/** Open Dental writes year 1 ("0001-01-01") for an empty time. Nothing before 1900 is a real appointment or entry time. */
const FIRST_REAL_YEAR = 1900;
const isReal = (t: OdTime) => t.year >= FIRST_REAL_YEAR;

/** Parses exactly "yyyy-MM-dd HH:mm:ss +hh:mm". Anything else, or a date that does not exist, is null. */
export function parseOdTime(text: string): OdTime | null {
  if (typeof text !== "string") return null;
  const m = TIME.exec(text);
  if (m === null) return null;
  const [year, month, day, hour, minute, second, offH, offM] = [m[1], m[2], m[3], m[4], m[5], m[6], m[8], m[9]].map(Number);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59 || offH > 14 || offM > 59) return null;
  // setUTCFullYear, because Date.UTC reads years 0 to 99 as 1900 to 1999.
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  d.setUTCHours(hour, minute, second, 0);
  // A day that rolled over (Feb 30) is not a real date.
  if (d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  const offsetMinutes = (m[7] === "-" ? -1 : 1) * (offH * 60 + offM);
  return { local: text.slice(0, 19), offsetMinutes, epochMs: d.getTime() - offsetMinutes * 60_000, year };
}

const ACTIVE = new Set(["Scheduled", "Complete", "ASAP"]);
const INACTIVE = new Set(["Broken", "UnschedList", "Planned", "PtNote", "PtNoteCompleted"]);

/** Active: Scheduled, Complete, ASAP. Inactive: Broken, UnschedList, Planned, PtNote, PtNoteCompleted. Else unknown. */
export function activeFor(status: string): Active {
  if (ACTIVE.has(status)) return true;
  if (INACTIVE.has(status)) return false;
  return "unknown";
}

const ERRORS: Record<CouldNotReadReason, { message: string; fix: string }> = {
  od_bad_request: {
    message: "Open Dental rejected our request as malformed.",
    fix: "This is a bug in Overhear, not in the office. Report it with the date or appointment number you asked for.",
  },
  office_unreachable: {
    message: "Open Dental answered 400 and did not blame our request. The office server may be off.",
    fix: "Check that the office's Open Dental server is on and online, then read again.",
  },
  rate_limited: { message: "Open Dental asked us to slow down (429).", fix: "Wait, then read again. Overhear spaces its requests; do not run two readers at once." },
  timeout: { message: "Open Dental did not answer in time.", fix: "Read again later." },
  server_error: { message: "Open Dental had a server error.", fix: "Read again later." },
  network: { message: "The request to Open Dental did not complete.", fix: "Check this computer's connection, then read again." },
  unauthorized: { message: "Open Dental refused the key (401 or 403).", fix: "Check the keys in the Overhear folder (opendental.json) and that the key may read appointments." },
  unexpected_status: { message: "Open Dental answered with a status Overhear has no rule for.", fix: "Read again later. If it keeps happening, report the status code." },
  unreadable_response: { message: "Open Dental's answer is not in the shape Overhear relies on.", fix: "Report it. The appointment is neither confirmed nor missing." },
  too_many_pages: { message: "The day's list did not end.", fix: "Read a single day again. If it keeps happening, report it." },
  aborted: { message: "The read was cancelled.", fix: "Read again when ready." },
};

export function scheduleError(reason: CouldNotReadReason): ScheduleError {
  return { code: reason, ...ERRORS[reason] };
}

export function couldNotRead(reason: CouldNotReadReason, recordId: string | null, readAtMs: number): CouldNotReadRead {
  return { source: "opendental", outcome: "could_not_read", recordId, reason, error: scheduleError(reason), readAtMs };
}

export function mapAbsent(recordId: string, readAtMs: number): AbsentRead {
  return { source: "opendental", outcome: "absent", recordId, readAtMs };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const wholeNumber = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) ? v : null);

/** Pattern is one character per 5 minutes: "/" is time with the provider, "X" is not. Anything else is unknown. */
export function lengthOf(pattern: unknown): number | null {
  return typeof pattern === "string" && /^[/X]{1,288}$/.test(pattern) ? pattern.length * 5 : null;
}

/**
 * One appointment row (a single read, a list item or a history snapshot) as a ScheduleRead. Needs AptNum, PatNum, a
 * string AptStatus and the offset-carrying AptDateTime, SecDateTEntry and DateTStamp. A row missing any of them is
 * could_not_read: we cannot tell, so we do not guess. An unknown status string is still found, with active "unknown".
 */
export function mapAppointment(raw: unknown, readAtMs: number): ScheduleRead {
  if (!isRecord(raw)) return couldNotRead("unreadable_response", null, readAtMs);
  const aptNum = wholeNumber(raw.AptNum);
  const recordId = aptNum === null ? null : String(aptNum);
  const patNum = wholeNumber(raw.PatNum);
  const start = parseOdTime(raw.AptDateTime as string);
  const created = parseOdTime(raw.SecDateTEntry as string);
  const changed = parseOdTime(raw.DateTStamp as string);
  if (recordId === null || patNum === null || typeof raw.AptStatus !== "string" || start === null || created === null || changed === null) {
    return couldNotRead("unreadable_response", recordId, readAtMs);
  }
  const server = typeof raw.serverDateTime === "string" ? parseOdTime(raw.serverDateTime) : null;
  const found: FoundRead = {
    source: "opendental",
    outcome: "found",
    recordId,
    patientRef: String(patNum),
    status: raw.AptStatus,
    active: activeFor(raw.AptStatus),
    // An empty start (year 1) keeps the read found with an unknown start. An empty entry or change time is null.
    startLocal: isReal(start) ? start.local : null,
    startOffsetMinutes: isReal(start) ? start.offsetMinutes : null,
    createdAt: isReal(created) ? created.epochMs : null,
    createdOffsetMinutes: isReal(created) ? created.offsetMinutes : null,
    changedAt: isReal(changed) ? changed.epochMs : null,
    changedOffsetMinutes: isReal(changed) ? changed.offsetMinutes : null,
    note: typeof raw.Note === "string" ? raw.Note : "",
    op: wholeNumber(raw.Op),
    provNum: wholeNumber(raw.ProvNum),
    lengthMinutes: lengthOf(raw.Pattern),
    serverTimeMs: server === null || !isReal(server) ? null : server.epochMs,
    serverOffsetMinutes: server === null || !isReal(server) ? null : server.offsetMinutes,
    readAtMs,
  };
  return found;
}

export type Classified = { kind: "ok" } | { kind: "absent" } | { kind: "fail"; reason: CouldNotReadReason; retry: boolean };

/**
 * A 400 that names one of our parameters or a format is our own bad request.
 * UNVERIFIED: this pattern is matched against the one bad-request body we have (the "dateStart format must be
 * yyyy-MM-dd." fixture). We have never seen a real "office server off" 400 body, so the rule that every other 400 means
 * "office off" is a guess. Both outcomes are could_not_read, never absent, so a wrong guess only changes the retry.
 */
const NAMES_OUR_REQUEST = /\b(dateStart|dateEnd|Offset|DateTimeFormatString|AptNum)\b|\bformat\b|\bmust be\b/i;

function messageOf(body: string): string {
  try {
    const json: unknown = JSON.parse(body);
    return typeof json === "string" ? json : body;
  } catch {
    return body;
  }
}

/**
 * What an HTTP answer means.
 * - 2xx: ok.
 * - 404 whose body is the JSON string "Appointment not found.": absent. The only absent signal.
 * - 400 naming a parameter or format: our own bad request, a bug, never retried. Any other 400 is the office server being
 *   off: could not read, retried. A 400 is never absent.
 * - 429, 504 and 5xx: could not read, retried.
 * - 401 and 403: the key, not retried. Anything else: could not read, not retried.
 */
export function classifyResponse(status: number, body: string): Classified {
  if (status >= 200 && status < 300) return { kind: "ok" };
  if (status === 404) {
    return messageOf(body) === "Appointment not found." ? { kind: "absent" } : { kind: "fail", reason: "unexpected_status", retry: false };
  }
  if (status === 400) {
    return NAMES_OUR_REQUEST.test(messageOf(body))
      ? { kind: "fail", reason: "od_bad_request", retry: false }
      : { kind: "fail", reason: "office_unreachable", retry: true };
  }
  if (status === 429) return { kind: "fail", reason: "rate_limited", retry: true };
  if (status === 504) return { kind: "fail", reason: "timeout", retry: true };
  if (status >= 500) return { kind: "fail", reason: "server_error", retry: true };
  if (status === 401 || status === 403) return { kind: "fail", reason: "unauthorized", retry: false };
  return { kind: "fail", reason: "unexpected_status", retry: false };
}

/**
 * An appointment's history rows (GET /histappointments) as a HistoryRead. Every row counts as an event. Open Dental's
 * HistApptAction is one of Created, Changed, Missed, Cancelled or Deleted, and only Deleted is a removal: the stamp of the
 * first such row is deletedAtMs. A body that is not a list of objects, or a Deleted row with no readable stamp, is
 * unreadable: we know something is wrong, never that nothing happened.
 */
export function mapHistory(json: unknown): HistoryRead {
  if (!Array.isArray(json) || !json.every((r) => typeof r === "object" && r !== null && !Array.isArray(r))) return { status: "could_not_read", reason: "unreadable_response" };
  const removed = (json as Record<string, unknown>[]).find((r) => r.HistApptAction === "Deleted");
  if (removed === undefined) return { status: "read", events: json.length, deletedAtMs: null };
  const at = typeof removed.HistDateTStamp === "string" ? parseOdTime(removed.HistDateTStamp) : null;
  if (at === null || !isReal(at)) return { status: "could_not_read", reason: "unreadable_response" };
  return { status: "read", events: json.length, deletedAtMs: at.epochMs };
}

const NAME_MAX = 80;
/** A name part as text a person could say: control and invisible characters dropped, spaces collapsed, cut to a sane length. */
const cleanName = (v: unknown): string => (typeof v === "string" ? v.replace(/\p{C}/gu, "").replace(/\s+/g, " ").trim().slice(0, NAME_MAX).trim() : "");

/**
 * The rows of GET /providers as the practice's providers. A row needs a positive whole ProvNum and text (or no) FName,
 * LName and Abbr; any other row makes the whole list unreadable (null), because a list with a provider missing could turn
 * "two doctors share a surname" into "one". The names are what a caller could hear: "Dr. LName", "FName LName", then the
 * abbreviation. A provider appearing twice (paging while rows change) keeps its first row. Hidden providers stay: a booking
 * can be under one.
 * Only the id and the names leave this function: a live row also holds personal fields (SSN, Birthdate), and nothing else of it
 * is kept. Checked against the public test database on 2026-12-11: GET /providers is a plain list of rows with ProvNum, FName,
 * LName, Abbr and IsHidden (see fixtures/providers-test-database.json).
 */
export function mapProviders(rows: unknown[]): Provider[] | null {
  const out = new Map<string, Provider>();
  for (const raw of rows) {
    if (!isRecord(raw)) return null;
    const num = wholeNumber(raw.ProvNum);
    if (num === null || num < 1) return null;
    for (const key of ["FName", "LName", "Abbr"] as const) {
      if (raw[key] !== undefined && raw[key] !== null && typeof raw[key] !== "string") return null;
    }
    const id = String(num);
    if (out.has(id)) continue;
    const [first, last, abbr] = [cleanName(raw.FName), cleanName(raw.LName), cleanName(raw.Abbr)];
    const names = [last ? `Dr. ${last}` : "", first && last ? `${first} ${last}` : last ? "" : first, abbr].filter((n) => n !== "").map((n) => n.slice(0, NAME_MAX));
    out.set(id, { id, names: [...new Set(names)] });
  }
  return [...out.values()];
}
