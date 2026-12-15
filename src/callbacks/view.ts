// What the "Patients to call back" page says, worked out from callbackList: the headline, the status line and the words for
// each row's call time. Pure: the clock and the sample ids come in. The page itself (src/app/callbacks) only lays this out.
import { clinicZone, zoneLabel } from "@/lib/zone-label";
import { visitDateOf } from "@/schedule/lifecycle";
import type { CallReport } from "@/report/schema";
import { deskRow, isClosedStatus, isWaitingStatus, type DeskState, type RowStatus } from "./desk";
import { callbackList, isPromiseKind, visitInZone, type CallbackCounts, type CallbackRow, type CouldntCheck, type CallMeta, type DeskView, type Visit } from "./rows";

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);
const pad = (n: number) => String(n).padStart(2, "0");

export const PAGE_WORDS = {
  title: "Patients to call back",
  skipToMain: "Skip to the list",
  listHeading: "Patients to call back",
  couldntCheckHeading: "Couldn't check yet",
  cantTellHeading: "Couldn't check",
  doctorHeading: "On the schedule, doctor not confirmed",
  told: "Told",
  patientCalled: "Patient called",
  schedule: "Schedule",
  /** The label of the line on a row about a promise that is not a booking. */
  happened: "What happened",
  openCall: "Open call",
  sampleTag: "Sample call",
  /** Under the tag of a sample that is an edited copy of a real call, before what was changed. */
  editedFrom: "Edited copy of a real call:",
  /** What a sample whose booking failed during the call says it was edited to, in place of its longer case note. */
  editedFailed: "The booking failed.",
  noName: "Name not on the call",
  /** Said near the top of the hosted page: whose calls these are. */
  madeUp: "These are sample calls to a made-up clinic, with made-up patients, and any demo calls you made yourself.",
  noCallsHead: "No calls yet.",
  noCallsMore: " Overhear checks new bookings as soon as the assistant takes a call.",
  /** Local mode, nothing to show yet: what is true depends on what is connected. */
  empty: {
    nothingHead: "Nothing is connected yet.",
    nothingMore: " Connect Retell to bring in calls, and Open Dental to check their bookings.",
    noRetellHead: "Retell isn't connected.",
    noRetellMore: " Connect it to bring in calls and check their bookings.",
    noOpenDentalMore: " Until Open Dental is connected, Overhear can't check their bookings against the schedule.",
    settings: "Open Settings",
  },
  noBookingsHead: "No bookings to check in these calls.",
  allGood: (n: number) => `All ${n} ${plural(n, "booking", "bookings")} from these calls ${plural(n, "is", "are")} on the schedule.`,
  noOneHead: "No one needs a call back.",
  needHead: (n: number) => `${n} ${plural(n, "patient needs", "patients need")} a call back.`,
  /** "yet" only for what a later read could still answer; a reset is permanent. */
  couldntMore: (n: number, cant = 0) =>
    `${n > 0 ? ` ${n} ${plural(n, "booking", "bookings")} couldn't be checked yet.` : ""}${cant > 0 ? ` ${cant} ${plural(cant, "booking", "bookings")} couldn't be checked.` : ""}`,
  firstVisit: (when: string) => ` The first visit is ${when}.`,
  checked: (when: string) => `Checked ${when}.`,
  onSchedule: (on: number, total: number) => `${on} of ${total} ${plural(total, "booking", "bookings")} from these calls ${plural(on, "is", "are")} on the schedule.`,
  couldntStatus: (n: number) => `${n} couldn't be checked yet.`,
  cantTellStatus: (n: number) => `${n} couldn't be checked.`,
  /** Everyone left on the list has been dealt with; some rows are closed. */
  noOneElseHead: "No one else needs a call back.",
  rebookingsWaiting: (n: number) => ` ${n} ${plural(n, "rebooking is", "rebookings are")} waiting for the schedule.`,
  markedStatus: (n: number) => `${n} marked already on the schedule by the front desk.`,
  /** Rebooked rows Overhear does not look for on a schedule (a sample): the desk's word, counted, so closing one always shows. */
  rebookedByDeskStatus: (n: number) => `${n} marked rebooked by the front desk.`,
  rebookedStatus: (n: number) => `${n} ${plural(n, "is", "are")} rebooked and being checked.`,
} as const;

/** `whenText` is the visit in words ("today at 9:00 AM") for a row of the visitor's own calls whose visit is still to come. */
/** `edit` is, for a sample that is an edited copy of a real call, what was changed in it. */
export type ViewRow = CallbackRow & { sample: boolean; edit?: string; calledText?: string; whenText?: string };
export type ViewCouldnt = CouldntCheck & { sample: boolean; edit?: string; calledText?: string };

export type CallbackView = {
  state: "no_calls" | "no_bookings" | "all_good" | "list";
  headline: string;
  /** The grey half of the headline, after the first sentence. Empty when there is none. */
  more: string;
  status: string;
  rows: ViewRow[];
  couldntCheck: ViewCouldnt[];
  /** Could not be checked, for good (the schedule was reset after the call). */
  cantTell: ViewCouldnt[];
  /** On the schedule, with the doctor not confirmed. */
  doctorUnconfirmed: ViewCouldnt[];
  /** Built-in sample calls are part of the list, so the page says whose calls these are. */
  hasSamples: boolean;
  /** "Checked 7:02 AM." when the status line says so; the front desk's actions rebuild the status line from it. */
  checkedText?: string;
  counts: CallbackCounts;
  /** Rows the front desk closed, newest first. Empty until `applyDesk` runs. */
  closed: ClosedRow[];
};

/** A row that left the list because the front desk closed it. */
export type ClosedRow = {
  row: ViewRow;
  how: "rebooked_checking" | "rebooked_missing" | "rebooked_found" | "false_alarm";
  atMs: number;
  vendorAtMs?: number;
  /** The visit the recheck found, in words. Only for rebooked_found. */
  foundVisit?: string;
};

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function dayNumber(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return Date.UTC(y, m - 1, d) / 86_400_000;
}

/** "9:00 AM" from a wall time "09:00". */
function clock(hhmm: string): string {
  const [hh, mm] = hhmm.split(":").map(Number);
  return `${hh % 12 === 0 ? 12 : hh % 12}:${pad(mm)} ${hh < 12 ? "AM" : "PM"}`;
}

/** "today at 9:00 AM", "tomorrow", "Monday at 2:00 PM", "December 20". Null for a visit that is already past. */
export function visitWords(visit: Visit, nowMs: number, tz: string): string | null {
  const today = visitDateOf(nowMs, tz);
  if (today === null) return null;
  const diff = dayNumber(visit.date) - dayNumber(today);
  if (diff < 0) return null;
  const [, m, d] = visit.date.split("-").map(Number);
  const day = diff === 0 ? "today" : diff === 1 ? "tomorrow" : diff < 7 ? WEEKDAYS[new Date(dayNumber(visit.date) * 86_400_000).getUTCDay()] : `${MONTHS[m - 1]} ${d}`;
  return visit.time ? `${day} at ${clock(visit.time)}` : day;
}

/** The zone every time on this page is shown in: the clinic's (the policy's timezone), never the database stamp zone. */
const practiceTz = (r: CallReport): string => clinicZone(r);

function fmt(ms: number, tz: string, opts: Intl.DateTimeFormatOptions): string {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: tz, ...opts }).format(ms);
  } catch {
    return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", ...opts }).format(ms);
  }
}

/** "Thu 4:12 PM PT" for a call in the last week, "Thu, Nov 12, 4:12 PM PT" for an older one, with the year when it is not this year. The zone is the clinic's. */
export function calledWords(ms: number, tz: string, nowMs: number): string {
  const time = `${fmt(ms, tz, { hour: "numeric", minute: "2-digit" })} ${zoneLabel(ms, tz)}`;
  const age = nowMs - ms;
  if (age >= 0 && age < 6 * 86_400_000) return `${fmt(ms, tz, { weekday: "short" })} ${time}`;
  const sameYear = fmt(ms, tz, { year: "numeric" }) === fmt(nowMs, tz, { year: "numeric" });
  return `${fmt(ms, tz, sameYear ? { weekday: "short", month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" })}, ${time}`;
}

/** "7:02 AM PT" when the read was today, else with its day. The zone is the clinic's. */
function checkedWords(ms: number, tz: string, nowMs: number): string {
  const time = `${fmt(ms, tz, { hour: "numeric", minute: "2-digit" })} ${zoneLabel(ms, tz)}`;
  const day = (t: number) => fmt(t, tz, { year: "numeric", month: "numeric", day: "numeric" });
  if (day(ms) === day(nowMs)) return time;
  const sameYear = fmt(ms, tz, { year: "numeric" }) === fmt(nowMs, tz, { year: "numeric" });
  return `${fmt(ms, tz, sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" })}, ${time}`;
}

/**
 * The page, worked out. `samples` are the built-in sample calls: their rows carry no urgency and say nothing about "the first
 * visit" (their dates are long past); `own` are this visitor's own calls (or, in local mode, the calls pulled from Retell),
 * for which urgency and the first visit use the real clock.
 */
export function callbackView({ samples, own, nowMs, desk, meta, sampleEdits, checking, notConnected }: { samples: readonly CallReport[]; own: readonly CallReport[]; nowMs: number; desk?: DeskView; meta?: Readonly<Record<string, CallMeta | undefined>>; sampleEdits?: Readonly<Record<string, string>>; checking?: ReadonlySet<string>; notConnected?: ReadonlySet<string> }): CallbackView {
  const sampleIds = new Set(samples.map((r) => r.callId));
  const reports = [...own, ...samples.filter((r) => !own.some((o) => o.callId === r.callId))];
  const list = callbackList({ reports, nowMs, ...(desk ? { desk } : {}), ...(meta ? { meta } : {}), ...(checking ? { checking } : {}), ...(notConnected ? { notConnected } : {}) });
  const tzOf = new Map(reports.map((r) => [r.callId, practiceTz(r)] as const));
  const tzFor = (callId: string) => tzOf.get(callId) ?? "UTC";
  // A row's visit is a wall time in the practice's zone (the schedule's own); every time on the page is the clinic's, so it is moved there first.
  const dbTzOf = new Map(reports.map((r) => [r.callId, r.policy.schedule?.practiceTz ?? r.timezone] as const));
  const called = (ms: number | null, callId: string) => (ms === null ? {} : { calledText: calledWords(ms, tzFor(callId), nowMs) });

  const rows: ViewRow[] = list.rows.map((r) => {
    const sample = sampleIds.has(r.callId);
    const { urgency, ...rest } = r;
    const when = !sample && r.visit ? visitWords(visitInZone(r.visit, dbTzOf.get(r.callId) ?? tzFor(r.callId), tzFor(r.callId)), nowMs, tzFor(r.callId)) : null;
    const edit = sample && sampleEdits?.[r.callId] ? (r.kind === "booking_failed" ? PAGE_WORDS.editedFailed : sampleEdits[r.callId]) : undefined;
    return { ...rest, ...(!sample && urgency ? { urgency } : {}), sample, ...(edit ? { edit } : {}), ...called(r.calledAtMs, r.callId), ...(when ? { whenText: when } : {}) };
  });
  const toCouldnt = (r: CouldntCheck): ViewCouldnt => ({ ...r, sample: sampleIds.has(r.callId), ...(sampleIds.has(r.callId) && sampleEdits?.[r.callId] ? { edit: sampleEdits[r.callId] } : {}), ...called(r.calledAtMs, r.callId) });
  const couldntCheck: ViewCouldnt[] = list.couldntCheck.map(toCouldnt);
  const cantTell: ViewCouldnt[] = list.cantTell.map(toCouldnt);
  const doctorUnconfirmed: ViewCouldnt[] = list.doctorUnconfirmed.map(toCouldnt);

  const { counts } = list;
  // The status line's zone: the practice of the newest call.
  const newest = reports.reduce<CallReport | undefined>((a, b) => (a === undefined || (b.evidence.callStartMs ?? 0) > (a.evidence.callStartMs ?? 0) ? b : a), undefined);
  const statusTz = newest ? practiceTz(newest) : "UTC";

  // With only sample calls shown, a read time says nothing about this clinic's morning: keep the counts only.
  const checkedText = list.checkedAtMs !== null && own.length > 0 ? PAGE_WORDS.checked(checkedWords(list.checkedAtMs, statusTz, nowMs)) : undefined;
  const base = { rows, couldntCheck, cantTell, doctorUnconfirmed, status: statusOf(checkedText, counts, 0), hasSamples: sampleIds.size > 0, counts, closed: [], ...(checkedText ? { checkedText } : {}) };

  if (reports.length === 0) return { ...base, state: "no_calls", headline: PAGE_WORDS.noCallsHead, more: PAGE_WORDS.noCallsMore };
  if (counts.checked === 0 && counts.needCallback === 0) return { ...base, state: "no_bookings", headline: PAGE_WORDS.noBookingsHead, more: "", status: "" };
  if (counts.needCallback === 0 && counts.couldntCheck === 0 && counts.cantTell === 0 && counts.doctorUnconfirmed === 0) return { ...base, state: "all_good", headline: PAGE_WORDS.allGood(counts.checked), more: "" };
  if (counts.needCallback === 0) return { ...base, state: "list", headline: PAGE_WORDS.noOneHead, more: PAGE_WORDS.couldntMore(counts.couldntCheck, counts.cantTell) };

  // The first visit counts only calls that are not samples: a sample's visit is long past and says nothing about today.
  // Past visits sort first in the list, so skip any whose time has gone and take the soonest still to come.
  const when = rows.find((r) => r.whenText)?.whenText;
  return { ...base, state: "list", headline: PAGE_WORDS.needHead(patientsIn(rows)), more: when ? PAGE_WORDS.firstVisit(when) : "" };
}

/** The status line: when it was checked, how many are on the schedule, how many are rebooked and being checked, how many could not be. */
function statusOf(checkedText: string | undefined, counts: CallbackCounts, rebooked: number, marked = 0, rebookedByDesk = 0): string {
  const parts: string[] = [];
  if (checkedText) parts.push(checkedText);
  if (counts.checked > 0) parts.push(PAGE_WORDS.onSchedule(counts.onSchedule, counts.checked));
  if (marked > 0) parts.push(PAGE_WORDS.markedStatus(marked));
  if (rebooked > 0) parts.push(PAGE_WORDS.rebookedStatus(rebooked));
  if (rebookedByDesk > 0) parts.push(PAGE_WORDS.rebookedByDeskStatus(rebookedByDesk));
  if (counts.couldntCheck > 0) parts.push(PAGE_WORDS.couldntStatus(counts.couldntCheck));
  if (counts.cantTell > 0) parts.push(PAGE_WORDS.cantTellStatus(counts.cantTell));
  return parts.join(" ");
}

/**
 * The view with what the front desk did: rows they closed leave the list and the count (and are listed in `closed`, newest
 * first), and the headline and status line follow. Only the "list" state has rows, so any other state is returned as it is.
 * A rebooked row Overhear looks for on the schedule (`isChecked`, default every row that is not a sample) is "being checked" and counted so; a row marked already on the schedule is not counted anywhere, because
 * Overhear has not seen it on the schedule.
 */
export function applyDesk(view: CallbackView, desk: DeskState, isChecked: (row: ViewRow) => boolean = (row) => !row.sample): CallbackView {
  if (view.state !== "list") return view;
  const closed: ClosedRow[] = [];
  const rows: ViewRow[] = [];
  for (const r of view.rows) {
    const d = deskRow(desk, r.key);
    if (isClosedStatus(d.status) && d.closedAtMs !== undefined) {
      closed.push({ row: r, how: d.status as ClosedRow["how"], atMs: d.closedAtMs, ...(d.vendorAtMs !== undefined ? { vendorAtMs: d.vendorAtMs } : {}), ...(d.foundVisit !== undefined ? { foundVisit: d.foundVisit } : {}) });
    } else rows.push(r);
  }
  closed.sort((a, b) => b.atMs - a.atMs);
  const need = rows.length;
  // Only a row Overhear really looks for on the schedule is "waiting": a sample, or a copy that does not read the schedule, never is.
  const rebooked = closed.filter((c) => isWaitingStatus(c.how as RowStatus) && isChecked(c.row)).length;
  const when = rows.find((r) => r.whenText)?.whenText;
  const cc = view.counts.couldntCheck;
  const cant = view.counts.cantTell;
  let headline: string;
  let more: string;
  if (need > 0) {
    headline = PAGE_WORDS.needHead(patientsIn(rows));
    more = when ? PAGE_WORDS.firstVisit(when) : "";
  } else if (closed.length > 0) {
    headline = PAGE_WORDS.noOneElseHead;
    more = `${rebooked > 0 ? PAGE_WORDS.rebookingsWaiting(rebooked) : ""}${cc + cant > 0 ? PAGE_WORDS.couldntMore(cc, cant) : ""}`;
  } else {
    headline = PAGE_WORDS.noOneHead;
    more = cc + cant > 0 ? PAGE_WORDS.couldntMore(cc, cant) : "";
  }
  // A rebooked row that is not looked up (a sample) has no recheck to report on, so the status line counts it as the desk's word.
  const rebookedByDesk = closed.filter((c) => isWaitingStatus(c.how as RowStatus) && !isChecked(c.row)).length;
  return { ...view, rows, closed, headline, more, status: statusOf(view.checkedText, view.counts, rebooked, closed.filter((c) => c.how === "false_alarm" && !isPromiseKind(c.row.kind)).length, rebookedByDesk) };
}

/** How many different patients the rows are for. Two rows for one verified patient are one patient; a row with no identity counts on its own, and two names alone are never merged. */
function patientsIn(rows: readonly ViewRow[]): number {
  // The same id under two different names is two patients: the list shows two names, so the count says two. A row with no name
  // on the call is not told apart from a named one, so it is never split off by that alone.
  const seen: { key: string; name?: string }[] = [];
  for (const r of rows) {
    const key = r.patientKey ?? `call:${r.callId}`;
    const name = r.patient?.toLowerCase();
    const same = seen.find((s) => s.key === key && (s.name === undefined || name === undefined || s.name === name));
    if (same) same.name ??= name;
    else seen.push({ key, ...(name !== undefined ? { name } : {}) });
  }
  return seen.length;
}
