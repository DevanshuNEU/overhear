// The schedule recheck after the front desk marks a row Rebooked: is there a new visit for the same patient? Pure, over rows
// the reader already read. A visit counts as the rebooking when it is an active appointment for this patient, entered after the
// original call ended (the front desk often books in Open Dental before clicking Rebooked), and not one of the bookings the call itself made. Of those, the soonest one still to come wins.
import type { FoundRead, ScheduleRead } from "@/schedule/types";

/** How often the page asks the schedule while it looks for the new visit, and for how long one look lasts. */
export const POLL_EVERY_MS = 30_000;
export const POLL_WINDOW_MS = 5 * 60_000;

/** A new visit may be stamped this much before the call's end by a clock that runs behind ours. */
export const CLOCK_SKEW_MS = 2 * 60_000;

export type Rebooking = { id: string; startLocal: string; provNum: number | null };

export type RebookingOptions = {
  /** Visits that began before this are not offered as the new visit. Only used when a row's start carries its offset. */
  nowMs?: number;
  /** Appointment numbers that are not new: the bookings the call made. */
  exclude?: readonly string[];
  /** When set, only these appointment numbers can be the new visit. The hosted copy passes the bookings its visitor's own calls made. */
  only?: readonly string[];
};

/** The start as an instant, or null when the row has no start or no offset to read it with. */
function startInstant(r: FoundRead): number | null {
  if (r.startLocal === null || r.startOffsetMinutes === null) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(r.startLocal);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  return Date.UTC(y, mo - 1, d, h, mi, s) - r.startOffsetMinutes * 60_000;
}

/**
 * The new visit for `patientRef` among `rows`, or null. An unreadable or absent row is never a visit. A row whose entry time is
 * unknown is not shown to be new, so it is not one either.
 */
export function findRebooking(rows: readonly ScheduleRead[], patientRef: string, callEndedMs: number, options: RebookingOptions = {}): Rebooking | null {
  const exclude = new Set(options.exclude ?? []);
  const only = options.only === undefined ? null : new Set(options.only);
  const hits = rows.filter((r): r is FoundRead & { startLocal: string } => {
    if (r.outcome !== "found" || r.startLocal === null) return false;
    if (r.patientRef !== patientRef || r.active !== true || exclude.has(r.recordId)) return false;
    if (only !== null && !only.has(r.recordId)) return false;
    if (r.createdAt === null || r.createdAt < callEndedMs - CLOCK_SKEW_MS) return false;
    const at = startInstant(r);
    return options.nowMs === undefined || at === null || at >= options.nowMs;
  });
  // The start is wall time in the practice's one zone, so the text sorts by time; the appointment number breaks a tie.
  hits.sort((a, b) => a.startLocal.localeCompare(b.startLocal) || Number(a.recordId) - Number(b.recordId));
  const first = hits[0];
  return first ? { id: first.recordId, startLocal: first.startLocal, provNum: first.provNum } : null;
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "Monday, December 14 at 9:00 AM" from a wall time "2026-12-14 09:00:00". No zone moves it: it is the practice's own clock. */
export function visitSentence(startLocal: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/.exec(startLocal);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  if (mo < 1 || mo > 12) return null;
  const weekday = WEEKDAYS[new Date(Date.UTC(y, mo - 1, d)).getUTCDay()];
  return `${weekday}, ${MONTHS[mo - 1]} ${d} at ${h % 12 === 0 ? 12 : h % 12}:${String(mi).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}
