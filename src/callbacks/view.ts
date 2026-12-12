// What the "Patients to call back" page says, worked out from callbackList: the headline, the status line and the words for
// each row's call time. Pure: the clock and the sample ids come in. The page itself (src/app/callbacks) only lays this out.
import { visitDateOf } from "@/schedule/lifecycle";
import type { CallReport } from "@/report/schema";
import { callbackList, type CallbackRow, type CouldntCheck, type Visit } from "./rows";

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);
const pad = (n: number) => String(n).padStart(2, "0");

export const PAGE_WORDS = {
  title: "Patients to call back",
  skipToMain: "Skip to the list",
  listHeading: "Patients to call back",
  couldntCheckHeading: "Couldn't check yet",
  told: "Told",
  schedule: "Schedule",
  openCall: "Open call",
  sampleTag: "Sample call",
  noName: "Name not on the call",
  /** Said near the top of the hosted page: whose calls these are. */
  madeUp: "These are sample calls to a made-up clinic, with made-up patients, and any demo calls you made yourself.",
  noCallsHead: "No calls yet.",
  noCallsMore: " Overhear checks new bookings as soon as the assistant takes a call.",
  noBookingsHead: "No bookings to check in these calls.",
  allGood: (n: number) => `All ${n} ${plural(n, "booking", "bookings")} from these calls ${plural(n, "is", "are")} on the schedule.`,
  noOneHead: "No one needs a call back.",
  needHead: (n: number) => `${n} ${plural(n, "patient needs", "patients need")} a call back.`,
  couldntMore: (n: number) => ` ${n} ${plural(n, "booking", "bookings")} couldn't be checked yet.`,
  firstVisit: (when: string) => ` The first visit is ${when}.`,
  checked: (when: string) => `Checked ${when}.`,
  onSchedule: (on: number, total: number) => `${on} of ${total} ${plural(total, "booking", "bookings")} from these calls ${plural(on, "is", "are")} on the schedule.`,
  couldntStatus: (n: number) => `${n} couldn't be checked yet.`,
} as const;

export type ViewRow = CallbackRow & { sample: boolean; calledText?: string };
export type ViewCouldnt = CouldntCheck & { sample: boolean; calledText?: string };

export type CallbackView = {
  state: "no_calls" | "no_bookings" | "all_good" | "list";
  headline: string;
  /** The grey half of the headline, after the first sentence. Empty when there is none. */
  more: string;
  status: string;
  rows: ViewRow[];
  couldntCheck: ViewCouldnt[];
  /** Built-in sample calls are part of the list, so the page says whose calls these are. */
  hasSamples: boolean;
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

const practiceTz = (r: CallReport): string => r.policy.schedule?.practiceTz ?? r.timezone;

function fmt(ms: number, tz: string, opts: Intl.DateTimeFormatOptions): string {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: tz, ...opts }).format(ms);
  } catch {
    return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", ...opts }).format(ms);
  }
}

/** "Thu 4:12 PM" for a call in the last week, "Thu, Nov 12, 4:12 PM" for an older one, with the year when it is not this year. */
export function calledWords(ms: number, tz: string, nowMs: number): string {
  const time = fmt(ms, tz, { hour: "numeric", minute: "2-digit" });
  const age = nowMs - ms;
  if (age >= 0 && age < 6 * 86_400_000) return `${fmt(ms, tz, { weekday: "short" })} ${time}`;
  const sameYear = fmt(ms, tz, { year: "numeric" }) === fmt(nowMs, tz, { year: "numeric" });
  return `${fmt(ms, tz, sameYear ? { weekday: "short", month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" })}, ${time}`;
}

/** "7:02 AM" when the read was today, else with its day. */
function checkedWords(ms: number, tz: string, nowMs: number): string {
  const time = fmt(ms, tz, { hour: "numeric", minute: "2-digit" });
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
export function callbackView({ samples, own, nowMs }: { samples: readonly CallReport[]; own: readonly CallReport[]; nowMs: number }): CallbackView {
  const sampleIds = new Set(samples.map((r) => r.callId));
  const reports = [...own, ...samples.filter((r) => !own.some((o) => o.callId === r.callId))];
  const list = callbackList({ reports, nowMs });
  const tzOf = new Map(reports.map((r) => [r.callId, practiceTz(r)] as const));
  const tzFor = (callId: string) => tzOf.get(callId) ?? "UTC";
  const called = (ms: number | null, callId: string) => (ms === null ? {} : { calledText: calledWords(ms, tzFor(callId), nowMs) });

  const rows: ViewRow[] = list.rows.map((r) => {
    const sample = sampleIds.has(r.callId);
    const { urgency, ...rest } = r;
    return { ...rest, ...(!sample && urgency ? { urgency } : {}), sample, ...called(r.calledAtMs, r.callId) };
  });
  const couldntCheck: ViewCouldnt[] = list.couldntCheck.map((r) => ({ ...r, sample: sampleIds.has(r.callId), ...called(r.calledAtMs, r.callId) }));

  const { counts } = list;
  // The status line's zone: the practice of the newest call.
  const newest = reports.reduce<CallReport | undefined>((a, b) => (a === undefined || (b.evidence.callStartMs ?? 0) > (a.evidence.callStartMs ?? 0) ? b : a), undefined);
  const statusTz = newest ? practiceTz(newest) : "UTC";

  const parts: string[] = [];
  // With only sample calls shown, a read time says nothing about this clinic's morning: keep the counts only.
  if (list.checkedAtMs !== null && own.length > 0) parts.push(PAGE_WORDS.checked(checkedWords(list.checkedAtMs, statusTz, nowMs)));
  if (counts.checked > 0) parts.push(PAGE_WORDS.onSchedule(counts.onSchedule, counts.checked));
  if (counts.couldntCheck > 0) parts.push(PAGE_WORDS.couldntStatus(counts.couldntCheck));
  const base = { rows, couldntCheck, status: parts.join(" "), hasSamples: sampleIds.size > 0 };

  if (reports.length === 0) return { ...base, state: "no_calls", headline: PAGE_WORDS.noCallsHead, more: PAGE_WORDS.noCallsMore };
  if (counts.checked === 0) return { ...base, state: "no_bookings", headline: PAGE_WORDS.noBookingsHead, more: "", status: "" };
  if (counts.needCallback === 0 && counts.couldntCheck === 0) return { ...base, state: "all_good", headline: PAGE_WORDS.allGood(counts.checked), more: "" };
  if (counts.needCallback === 0) return { ...base, state: "list", headline: PAGE_WORDS.noOneHead, more: PAGE_WORDS.couldntMore(counts.couldntCheck) };

  // The first visit counts only calls that are not samples: a sample's visit is long past and says nothing about today.
  // Past visits sort first in the list, so skip any whose time has gone and take the soonest still to come.
  let when: string | null = null;
  for (const r of rows) {
    if (r.sample || !r.visit) continue;
    when = visitWords(r.visit, nowMs, tzFor(r.callId));
    if (when) break;
  }
  return { ...base, state: "list", headline: PAGE_WORDS.needHead(counts.needCallback), more: when ? PAGE_WORDS.firstVisit(when) : "" };
}
