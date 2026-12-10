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
  /** Appointment start as wall time in the office's zone, "yyyy-MM-dd HH:mm:ss". */
  startLocal: string;
  /** The office zone's offset from UTC at the start, in minutes (-480 for -08:00). */
  startOffsetMinutes: number;
  /** When the appointment was entered (SecDateTEntry), epoch ms. */
  createdAt: number;
  /** When it last changed (DateTStamp), epoch ms. */
  changedAt: number;
  note: string;
  /** Operatory number (Op). */
  op: number | null;
  /** Provider number (ProvNum). */
  provNum: number | null;
  /** The server's own clock when it answered (serverDateTime), epoch ms. Null when the row did not carry it. */
  serverTimeMs: number | null;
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

/** A day's appointments. A listing that failed part way is could_not_read as a whole: a partial day is never returned. */
export type DayListing =
  | { outcome: "listed"; reads: ScheduleRead[]; readAtMs: number }
  | { outcome: "could_not_read"; reason: CouldNotReadReason; error: ScheduleError; readAtMs: number };
