// What Overhear knows about one appointment in a practice's schedule, read from the practice system.
// Read-only: nothing under src/schedule changes a schedule.
//
// A read has one of three outcomes. They are different facts and must never be mixed up:
// - found: the system returned the appointment.
// - absent: the system said, in so many words, that this appointment does not exist. This is the only "missing" signal.
// - could_not_read: we do not know. The office server may be off, we may be rate limited, our own request may be wrong.
//   Never treat this as absent.

export type ScheduleSource = "opendental";

/** Why a read could not be made. */
export type CouldNotReadReason =
  | "od_bad_request" // Our request was wrong (a bug in Overhear). Not retried.
  | "office_unreachable" // Open Dental answered 400 with no complaint about our request: the office server is likely off.
  | "rate_limited" // 429
  | "timeout" // No answer in time, or 504
  | "server_error" // 5xx other than 504
  | "network" // The request never completed
  | "unauthorized" // 401 or 403: the key is wrong or lacks permission
  | "unexpected_status" // Some other status we have no rule for
  | "unreadable_response" // The answer arrived but is not in the shape we rely on
  | "too_many_pages" // A day listing never ended
  | "aborted"; // The caller cancelled

/** The same shape the rest of the repo uses for an error. */
export type ScheduleError = { code: CouldNotReadReason; message: string; fix: string };

/**
 * Whether the appointment holds a slot: true, false, or "unknown" when the status string is one we do not know.
 * "unknown" is never treated as active.
 */
export type Active = true | false | "unknown";

type Base = {
  source: ScheduleSource;
  /** When we read it, epoch ms. */
  readAtMs: number;
};

export type FoundRead = Base & {
  outcome: "found";
  /** The appointment number (AptNum), as a string. */
  recordId: string;
  /** The patient number (PatNum), as a string. */
  patientRef: string;
  /** The status string exactly as the system sent it. */
  status: string;
  active: Active;
  /**
   * Appointment start as wall time, "yyyy-MM-dd HH:mm:ss". Null when Open Dental holds no start (its empty value is
   * year 1; any year below 1900 counts as empty).
   *
   * WARNING, the offset's source is unverified. Open Dental formats times with .NET's "zzz", which uses the zone of the
   * machine doing the formatting. That may be Open Dental's cloud, not the office. We only saw Pacific. Until this is
   * checked against a non-Pacific office, or serverDateTime is checked against readAtMs, the engine must not compare
   * startLocal, startOffsetMinutes, createdAt or changedAt to call times.
   */
  startLocal: string | null;
  /** The offset from UTC that came with the start, in minutes (-480 for -08:00). Same warning as startLocal. */
  startOffsetMinutes: number | null;
  /** When the appointment was entered (SecDateTEntry), epoch ms. Null when empty. Same warning as startLocal. */
  createdAt: number | null;
  /** The offset that came with createdAt, in minutes. Null when createdAt is null. */
  createdOffsetMinutes: number | null;
  /** When it last changed (DateTStamp), epoch ms. Null when empty. Same warning as startLocal. */
  changedAt: number | null;
  /** The offset that came with changedAt, in minutes. Null when changedAt is null. */
  changedOffsetMinutes: number | null;
  note: string;
  /** Operatory number (Op). */
  op: number | null;
  /** Provider number (ProvNum). */
  provNum: number | null;
  /**
   * How long the appointment is, in minutes: the length of its Pattern times 5 (each character is one 5 minute block).
   * Null when Pattern is missing, empty or holds anything but "/" and "X". Null means unknown, never zero.
   */
  lengthMinutes: number | null;
  /** The server's own clock when it answered (serverDateTime), epoch ms. Null when the row did not carry it. */
  serverTimeMs: number | null;
  /** The offset that came with serverDateTime, in minutes. Absent or null when the row carried no server stamp. */
  serverOffsetMinutes?: number | null;
};

export type AbsentRead = Base & { outcome: "absent"; recordId: string };

export type CouldNotReadRead = Base & {
  outcome: "could_not_read";
  /** The appointment asked for, when the read was by number. Null for a day listing or an unreadable row. */
  recordId: string | null;
  reason: CouldNotReadReason;
  error: ScheduleError;
};

export type ScheduleRead = FoundRead | AbsentRead | CouldNotReadRead;

/**
 * A day's appointments. A listing that failed part way is could_not_read as a whole: a partial day is never returned.
 *
 * Missing from a listing is NEVER "absent". A listing can omit a row (paging while rows change, a filter, a bug). To
 * call an appointment absent, the engine must read it by number (readById) and get a 404, or list again. A listed day
 * that holds any could_not_read row is inconclusive for absence: the unreadable row could be the one we look for.
 */
export type DayListing =
  | { outcome: "listed"; reads: ScheduleRead[]; readAtMs: number }
  | { outcome: "could_not_read"; reason: CouldNotReadReason; error: ScheduleError; readAtMs: number };

/**
 * What a record's history showed. Same shape as the report's schedule_read history (a test keeps the reasons equal).
 * read: how many history rows there are, and when the first "Deleted" row was stamped (null when none is). An empty
 * history is read with 0 events. could_not_read: we do not know, which is never the same as "no events".
 */
export type HistoryRead = { status: "read"; events: number; deletedAtMs: number | null } | { status: "could_not_read"; reason: CouldNotReadReason };

/** One provider of the practice: its id (ProvNum, as text) and the names a caller could hear for it, "Dr. Osei" first. */
export type Provider = { id: string; names: string[] };

/**
 * The practice's providers (GET /providers). Either the whole list or could_not_read: a list that failed part way is never
 * returned, and a failed read is never an empty list.
 */
export type ProvidersRead = { outcome: "read"; providers: Provider[]; readAtMs: number } | { outcome: "could_not_read"; reason: CouldNotReadReason; readAtMs: number };
