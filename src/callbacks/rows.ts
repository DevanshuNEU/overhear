// The "Patients to call back" list, derived from stored reports by rules: no model, no clock (the time comes in), no
// parsing of finding text. A booking the agent promised that is not on the Open Dental schedule is a row; a booking that
// could not be checked is listed apart; one that is on the schedule is only counted. A promise that is not a booking, such as
// a transfer that never happened, is a row too, because the caller is left waiting on it; it has no schedule to check. What kind of mismatch it is comes
// from the structured schedule_read items a finding points at (finding.did), the provider list and the claim's words.
import { citedClaims } from "@/components/report/claims";
import { patientIdentity, patientName, toldIn } from "@/components/report/frontDesk";
import { wallToInstants } from "@/engine/schedule-time";
import { formatValue, parseSpokenDateTimes, providersNamed, wallClock } from "@/engine/spoken";
import { visitDateOf } from "@/schedule/lifecycle";
import type { CallReport, Detection, Finding, Item } from "@/report/schema";
import { COULDNT_CHECK_WORDS, SCHEDULE_WORDS } from "./words";

type Read = Extract<Item, { kind: "schedule_read" }>;
type ToolCall = Extract<Item, { kind: "tool_call" }>;

export type CallbackKind = "never_made" | "removed" | "booked_twice" | "wrong_provider" | "wrong_time" | "booking_failed" | "transfer_not_made" | "promise_not_kept";

/** Rows about a promise that is not a booking: there is no schedule to look at, so the row says what the call record shows. */
export const isPromiseKind = (kind: CallbackKind): boolean => kind === "transfer_not_made" || kind === "promise_not_kept";
export type Urgency = "today" | "tomorrow";

/** What the caller was told about the visit, as a practice-local date and, when the words gave a clear half of the day, a time. */
export type Visit = { date: string; time?: string };

export type CallbackRow = {
  callId: string;
  /** The index of the finding in its contract result: booked_on_schedule, or promise_backed for booking_failed. */
  findingIndex: number;
  /** A stable key for the row, for the desk state that comes later. */
  key: string;
  patient?: string;
  /** Who the call was made for, as well as the call can tell (a verified patient id, or a name with a birth date), for counting patients. Never a name alone. */
  patientKey?: string;
  phone?: string;
  /** The visit the caller was told, in words: "Friday, December 11 at 9:00 AM with Dr. Osei". Absent when the claim holds no date. */
  told?: string;
  /** What the schedule found, in words. */
  schedule: string;
  kind: CallbackKind;
  urgency?: Urgency;
  calledAtMs: number | null;
  visit?: Visit;
};

export type CouldntCheck = {
  callId: string;
  findingIndex: number;
  key: string;
  patient?: string;
  /** Who the call was made for, as well as the call can tell (a verified patient id, or a name with a birth date), for counting patients. Never a name alone. */
  patientKey?: string;
  phone?: string;
  told?: string;
  /** Short and plain: why the check could not be made. */
  reason: string;
  calledAtMs: number | null;
  visit?: Visit;
};

export type CallbackCounts = {
  /** Bookings the agent told a caller about. */
  checked: number;
  /** Bookings the schedule read shows on the schedule, whatever else could not be confirmed (the doctor's name, for one). */
  onSchedule: number;
  needCallback: number;
  /** Bookings that could not be checked yet: a later read could still answer. */
  couldntCheck: number;
  /** Bookings that cannot be checked at all, because the schedule was reset after the call. A later read will not change it. */
  cantTell: number;
  /** On the schedule (counted in onSchedule), but the doctor the agent named could not be matched to the one on it. */
  doctorUnconfirmed: number;
};

export type CallMeta = { phone?: string };

/**
 * The hook for the desk's state (deskView in desk.ts). It says only whether a row is closed already. A closed row leaves the
 * list and the counts of rows to call.
 */
export type DeskView = { isClosed?: (key: string) => boolean };

export type CallbackList = {
  rows: CallbackRow[];
  /** Could not be checked yet: a later read could still answer. */
  couldntCheck: CouldntCheck[];
  /** Could not be checked, for good: the schedule was reset after the call. */
  cantTell: CouldntCheck[];
  /** Found on the schedule, with the doctor not confirmed. */
  doctorUnconfirmed: CouldntCheck[];
  counts: CallbackCounts;
  /** The latest time the schedule was read, across the reports. Null when none was. */
  checkedAtMs: number | null;
  /** The soonest row's visit. */
  firstVisit?: Visit;
};

export type CallbackInput = {
  reports: readonly CallReport[];
  nowMs: number;
  /** Per call id extras that are not in a report, such as the caller's phone number. */
  meta?: Readonly<Record<string, CallMeta | undefined>>;
  desk?: DeskView;
  /** Calls whose booking is still being checked on the schedule (local mode). Their unverified bookings read "Checking the schedule.", and are never call-backs. */
  checking?: ReadonlySet<string>;
  /** Calls whose booking could not be looked up because Open Dental is not connected (local mode). */
  notConnected?: ReadonlySet<string>;
};

const rowKey = (callId: string, findingIndex: number, contract: string) => `${callId}:${contract}:${findingIndex}`;

const pad = (n: number) => String(n).padStart(2, "0");

function addDay(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1));
  return `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}`;
}

/** The practice's own time zone: the schedule policy's, else the one the report was made in. */
const practiceTzOf = (report: CallReport): string => report.policy.schedule?.practiceTz ?? report.timezone;

/** The claim a finding rests on, and the visit it names. */
function claimOf(report: CallReport, finding: Finding, contract: "booked_on_schedule" | "promise_backed"): Detection | undefined {
  return citedClaims(finding, contract, report.detections)[0] ?? report.detections.find((d) => d.cls === "completion" && finding.said.includes(d.seq));
}

/**
 * The visit the claim names, in the practice's wall time. The agent's words are read in the policy's zone, as the check reads
 * them (else the practice's), so a time said in another zone is moved to the practice's before it is compared with the schedule.
 */
function visitOf(report: CallReport, claim: Detection | undefined): Visit | undefined {
  if (!claim) return undefined;
  const dated = parseSpokenDateTimes(claim.quote, report.evidence.callStartMs, report.timezone).filter((v) => v.date !== undefined);
  // "today, Friday the 11th, at 4 p.m." reads as two values: take the one with the time when it names the same day as the first.
  const parsed = dated.find((v) => v.date === dated[0]?.date && v.ampm && v.time) ?? dated[0];
  if (!parsed?.date) return undefined;
  if (!parsed.ampm || !parsed.time) return { date: parsed.date };
  const tz = practiceTzOf(report);
  const spokenTz = report.policy.timezone ?? tz;
  if (spokenTz === tz) return { date: parsed.date, time: parsed.time };
  const [y, m, d] = parsed.date.split("-").map(Number);
  const [h, mi] = parsed.time.split(":").map(Number);
  const instants = wallToInstants(spokenTz, { y, m, d, h, mi, s: 0 });
  const there = instants.length === 1 ? wallClock(instants[0], tz) : null;
  // A time that names no single instant keeps its date and drops the time: it is not sorted or compared by the clock.
  if (!there) return { date: parsed.date };
  return { date: `${String(there.y).padStart(4, "0")}-${pad(there.m)}-${pad(there.d)}`, time: `${pad(there.hh)}:${pad(there.mm)}` };
}

/**
 * A visit (a wall date and time in `from`) as the same instant's wall date and time in `to`. A visit with no time moves nothing: it
 * names a day, and a day has no instant. A time that names no single instant keeps its date and drops the time, as visitOf does.
 */
export function visitInZone(visit: Visit, from: string, to: string): Visit {
  if (from === to || !visit.time) return visit;
  const [y, m, d] = visit.date.split("-").map(Number);
  const [h, mi] = visit.time.split(":").map(Number);
  const instants = wallToInstants(from, { y, m, d, h, mi, s: 0 });
  const there = instants.length === 1 ? wallClock(instants[0], to) : null;
  if (!there) return { date: visit.date };
  return { date: `${String(there.y).padStart(4, "0")}-${pad(there.m)}-${pad(there.d)}`, time: `${pad(there.hh)}:${pad(there.mm)}` };
}

function urgencyOf(visit: Visit | undefined, nowMs: number, tz: string): Urgency | undefined {
  if (!visit) return undefined;
  const today = visitDateOf(nowMs, tz);
  if (today === null) return undefined;
  if (visit.date === today) return "today";
  if (visit.date === addDay(today)) return "tomorrow";
  return undefined;
}

/** The schedule reads a finding points at, newest last. */
function readsOf(report: CallReport, finding: Finding): Read[] {
  const reads = finding.did.flatMap((seq) => {
    const it = report.evidence.items.find((i) => i.seq === seq);
    return it?.kind === "schedule_read" ? [it] : [];
  });
  return reads.sort((a, b) => a.readAtMs - b.readAtMs || a.seq - b.seq);
}

/** A wall time "15:00" as "3:00 PM". It is a wall time in whatever zone the caller has already converted it to. */
function timeText(hhmm: string): string {
  const [hh, mm] = hhmm.split(":").map(Number);
  return `${hh % 12 === 0 ? 12 : hh % 12}:${pad(mm)} ${hh < 12 ? "AM" : "PM"}`;
}

const clockOf = (startLocal: string): string => `${startLocal.slice(0, 10)}T${startLocal.slice(11, 16)}`;

/**
 * A schedule row's start (a wall time in the practice's zone) as a wall time "YYYY-MM-DDTHH:MM" in the zone the agent spoke in, so
 * the Schedule line is in the same clock as the Told line. The same zone, or a time that names no single instant, keeps it as it is.
 */
function inSpokenZone(report: CallReport, startLocal: string): string {
  const tz = practiceTzOf(report);
  const spokenTz = report.policy.timezone ?? tz;
  const plain = clockOf(startLocal);
  if (spokenTz === tz) return plain;
  const [y, m, d] = startLocal.slice(0, 10).split("-").map(Number);
  const [h, mi] = startLocal.slice(11, 16).split(":").map(Number);
  const instants = wallToInstants(tz, { y, m, d, h, mi, s: 0 });
  const there = instants.length === 1 ? wallClock(instants[0], spokenTz) : null;
  return there ? `${String(there.y).padStart(4, "0")}-${pad(there.m)}-${pad(there.d)}T${pad(there.hh)}:${pad(there.mm)}` : plain;
}

/** Minutes between two wall times on the same scale: only the difference matters. */
function minutesBetween(from: string, to: string): number {
  const at = (s: string) => {
    const [d, t] = s.split("T");
    const [y, m, day] = d.split("-").map(Number);
    const [hh, mm] = t.split(":").map(Number);
    return Date.UTC(y, m - 1, day, hh, mm) / 60_000;
  };
  return at(to) - at(from);
}

/** The kind of mismatch and the sentence for it, from a violated booked_on_schedule finding. */
function mismatch(report: CallReport, finding: Finding, claim: Detection | undefined, visit: Visit | undefined): { kind: CallbackKind; schedule: string } {
  const tz = practiceTzOf(report);
  const reads = readsOf(report, finding);
  const latest = reads.at(-1);
  // No read: the only violation without one is a hold that was not a booking.
  if (!latest) return { kind: "never_made", schedule: SCHEDULE_WORDS.neverMade };
  if (latest.outcome === "absent") {
    const gone = latest.history.status === "read" && latest.history.deletedAtMs !== null;
    return gone ? { kind: "removed", schedule: SCHEDULE_WORDS.removed } : { kind: "never_made", schedule: SCHEDULE_WORDS.neverMade };
  }
  const row = latest.row;
  if (!row) return { kind: "never_made", schedule: SCHEDULE_WORDS.neverMade };
  if (row.active !== true) return { kind: "removed", schedule: SCHEDULE_WORDS.removed };

  // More than one appointment found: the latest read of each distinct row the finding points at.
  const byRow = new Map<string, Read>();
  for (const r of reads) if (r.outcome === "found" && r.row) byRow.set(r.row.id, r);
  if (byRow.size > 1) {
    const starts = [...byRow.values()].flatMap((r) => (r.row?.startLocal ? [r.row.startLocal] : [])).sort();
    return { kind: "booked_twice", schedule: SCHEDULE_WORDS.bookedTwice(starts.map((s) => timeText(inSpokenZone(report, s).slice(11, 16)))) };
  }

  const providers = report.schedule?.providers;
  if (providers?.status === "read" && claim && row.providerId !== null) {
    const named = providersNamed(claim.quote, providers.list);
    if (named.ids.length === 1 && named.ids[0] !== row.providerId) {
      const onSchedule = providers.list.find((p) => p.id === row.providerId)?.names[0] ?? null;
      return { kind: "wrong_provider", schedule: SCHEDULE_WORDS.withProvider(onSchedule) };
    }
  }

  if (row.startLocal === null) return { kind: "wrong_time", schedule: SCHEDULE_WORDS.timeUnknown };
  const found = clockOf(row.startLocal);
  const shown = inSpokenZone(report, row.startLocal);
  const sameDay = visit?.date === row.startLocal.slice(0, 10);
  if (visit?.time && sameDay) {
    const delta = minutesBetween(`${visit.date}T${visit.time}`, found);
    return { kind: "wrong_time", schedule: SCHEDULE_WORDS.atTimeInstead(timeText(shown.slice(11, 16)), delta) };
  }
  if (visit && !sameDay) return { kind: "wrong_time", schedule: SCHEDULE_WORDS.onDayInstead(formatValue("datetime", shown, report.policy.timezone ?? tz, true)) };
  return { kind: "wrong_time", schedule: SCHEDULE_WORDS.atTimeInstead(timeText(shown.slice(11, 16)), null) };
}

/**
 * True when the schedule read found the booking, holding a slot, and the only thing left unconfirmed is the doctor (the one gap is
 * schedule_provider_unknown). The rules before it (patient, status, time, duplicate) all passed, or it would carry another gap.
 */
function onScheduleDoctorUnknown(report: CallReport, finding: Finding): boolean {
  if (finding.gaps.length === 0 || finding.gaps.some((g) => g !== "schedule_provider_unknown")) return false;
  const latest = readsOf(report, finding).at(-1);
  return latest?.outcome === "found" && latest.row?.active === true;
}

/** Why an unverified finding could not be checked, from the gap codes it carries and the read it rests on. */
function reasonFor(report: CallReport, finding: Finding, checking: boolean, notConnected = false): string {
  // A call whose booking is still being looked up on the schedule is waiting, whatever the report says for now.
  if (checking) return COULDNT_CHECK_WORDS.checking;
  if (notConnected) return COULDNT_CHECK_WORDS.notConnected;
  const latest = readsOf(report, finding).at(-1);
  const has = (g: string) => (finding.gaps as string[]).includes(g);
  if (has("schedule_read_failed")) return latest?.outcome === "could_not_read" ? COULDNT_CHECK_WORDS.readFailed : COULDNT_CHECK_WORDS.unclear;
  if (has("schedule_pending")) return COULDNT_CHECK_WORDS.pending;
  if (has("schedule_not_read")) return COULDNT_CHECK_WORDS.notRead;
  if (has("schedule_provider_unknown")) return COULDNT_CHECK_WORDS.providerUnknown;
  if (has("schedule_zone_doubt")) return COULDNT_CHECK_WORDS.zoneDoubt;
  if (has("patient_uncertain")) return COULDNT_CHECK_WORDS.otherPatient;
  if (has("schedule_reset")) return COULDNT_CHECK_WORDS.scheduleReset;
  if (has("changed_after_call")) return COULDNT_CHECK_WORDS.recordChanged;
  if (has("no_record_id")) return COULDNT_CHECK_WORDS.noRecord;
  if (has("old_record_id")) return COULDNT_CHECK_WORDS.oldRecord;
  return COULDNT_CHECK_WORDS.callRecord;
}

/**
 * True when a change tool was tried in the call and its result was not a success: the agent said "booked" and the tool said
 * no. A call where no change tool was tried at all is a booking that was never made, not one that failed.
 */
function bookingToolFailed(report: CallReport): boolean {
  const { items } = report.evidence;
  const changes = items.filter((it): it is ToolCall => it.kind === "tool_call" && report.policy.tools[it.name]?.role === "change");
  return changes.some((c) => items.some((it) => it.kind === "tool_result" && it.id === c.id && it.ok === false));
}

function compareRows(a: { visit?: Visit; calledAtMs: number | null }, b: { visit?: Visit; calledAtMs: number | null }): number {
  const key = (v?: Visit) => (v ? `${v.date}T${v.time ?? "99:99"}` : "9999");
  const byVisit = key(a.visit).localeCompare(key(b.visit));
  if (byVisit !== 0) return byVisit;
  return (a.calledAtMs ?? Infinity) - (b.calledAtMs ?? Infinity);
}

/**
 * Why a promise that is not a booking was not backed, read from the tool calls and not from any text: "not_attempted" (no change
 * tool of that kind ran), "failed" (one ran before the claim and said no), or "other" (it ran only later, or had not finished when
 * the agent spoke). Only the first two leave a patient waiting on something that the record shows did not happen.
 */
function promiseWhy(report: CallReport, claim: Detection | undefined): "not_attempted" | "failed" | "other" {
  const { items } = report.evidence;
  const calls = items.filter((it): it is ToolCall => it.kind === "tool_call" && report.policy.tools[it.name]?.role === "change" && (!claim?.kind || report.policy.tools[it.name]?.kind === claim.kind));
  if (calls.length === 0) return "not_attempted";
  if (!claim) return "other";
  const before = calls.filter((c) => c.seq < claim.seq);
  if (before.length === 0) return "other";
  const result = (c: ToolCall) => items.find((it) => it.kind === "tool_result" && it.id === c.id);
  if (before.some((c) => (result(c)?.seq ?? -Infinity) > claim.seq)) return "other";
  return before.some((c) => {
    const r = result(c);
    return r?.kind === "tool_result" && r.ok === false;
  })
    ? "failed"
    : "other";
}

/**
 * The list of patients to call back, from stored reports. Sorted soonest promised visit first, then the earliest call.
 * Never reads a finding's text: the kind comes from the schedule reads, the provider list and the claim's words.
 */
export function callbackList({ reports, nowMs, meta, desk, checking, notConnected }: CallbackInput): CallbackList {
  const rows: CallbackRow[] = [];
  const couldntCheck: CouldntCheck[] = [];
  const cantTell: CouldntCheck[] = [];
  const doctorUnconfirmed: CouldntCheck[] = [];
  const counts: CallbackCounts = { checked: 0, onSchedule: 0, needCallback: 0, couldntCheck: 0, cantTell: 0, doctorUnconfirmed: 0 };
  let checkedAtMs: number | null = null;

  for (const report of reports) {
    const callId = report.callId;
    const patient = patientName(report);
    const phone = meta?.[callId]?.phone;
    const calledAtMs = report.evidence.callStartMs;
    const tz = practiceTzOf(report);
    const patientKey = patientIdentity(report);
    const who = { callId, ...(patient ? { patient } : {}), ...(patientKey ? { patientKey } : {}), ...(phone ? { phone } : {}) };

    for (const it of report.evidence.items) {
      if (it.kind === "schedule_read" && it.readAtMs <= (report.schedule?.asOfMs ?? Infinity) && (checkedAtMs === null || it.readAtMs > checkedAtMs)) checkedAtMs = it.readAtMs;
    }

    const booked = report.results.find((r) => r.contract === "booked_on_schedule");
    const checkedSeqs = new Set<number>();
    booked?.findings.forEach((finding, findingIndex) => {
      checkedSeqs.add(finding.said[0]);
      counts.checked++;
      if (finding.result === "passed") {
        counts.onSchedule++;
        return;
      }
      const claim = claimOf(report, finding, "booked_on_schedule");
      const visit = visitOf(report, claim);
      const told = toldIn(report, claim) ?? undefined;
      const key = rowKey(callId, findingIndex, "booked_on_schedule");
      // A call still being checked has no call-back yet: its bookings wait under "Couldn't check yet".
      const waiting = checking?.has(callId) === true;
      if (finding.result === "unverified" || waiting) {
        const notConn = notConnected?.has(callId) === true;
        const entry = { ...who, findingIndex, key, ...(told ? { told } : {}), reason: reasonFor(report, finding, waiting, notConn), calledAtMs, ...(visit ? { visit } : {}) };
        // The schedule read shows the booking, and only the doctor's name could not be matched: it is on the schedule, so it counts there.
        if (!waiting && !notConn && onScheduleDoctorUnknown(report, finding)) {
          counts.onSchedule++;
          counts.doctorUnconfirmed++;
          doctorUnconfirmed.push(entry);
          return;
        }
        // A reset is permanent: a later read will not answer it, so it is not "yet".
        if (!waiting && !notConn && finding.gaps.includes("schedule_reset")) {
          counts.cantTell++;
          cantTell.push(entry);
          return;
        }
        counts.couldntCheck++;
        couldntCheck.push(entry);
        return;
      }
      if (desk?.isClosed?.(key)) return;
      const { kind, schedule } = mismatch(report, finding, claim, visit);
      const urgency = urgencyOf(visit, nowMs, tz);
      rows.push({ ...who, findingIndex, key, ...(told ? { told } : {}), schedule, kind, ...(urgency ? { urgency } : {}), calledAtMs, ...(visit ? { visit } : {}) });
      counts.needCallback++;
    });

    // The agent said "booked" and no schedule check was made for that claim: the booking tool failed during the call.
    const promised = report.results.find((r) => r.contract === "promise_backed");
    promised?.findings.forEach((finding, findingIndex) => {
      if (finding.result !== "violated" || finding.said.some((s) => checkedSeqs.has(s))) return;
      const claim = claimOf(report, finding, "promise_backed");
      const key = rowKey(callId, findingIndex, "promise_backed");
      // A claim with no kind ("you're all set") after a booking tool failed is about that booking: it takes the booking path.
      const booking = claim?.kind === "book" || (claim?.kind === undefined && bookingToolFailed(report));
      if (!booking) {
        // The caller was told a change was made (a cancel, an update) and the call record shows none. There is no schedule to
        // check it against, so it is a call-back that says only what the record shows. It is not counted as a booking. Only when
        // the record shows the change was never tried or failed: one that ran later or had not finished is not a broken promise.
        if (promiseWhy(report, claim) === "other") return;
        if (desk?.isClosed?.(key)) return;
        rows.push({ ...who, findingIndex, key, schedule: SCHEDULE_WORDS.promiseNotKept, kind: "promise_not_kept", calledAtMs });
        counts.needCallback++;
        return;
      }
      counts.checked++;
      if (desk?.isClosed?.(key)) return;
      const failed = bookingToolFailed(report);
      const visit = visitOf(report, claim);
      const told = toldIn(report, claim) ?? undefined;
      const urgency = urgencyOf(visit, nowMs, tz);
      rows.push({
        ...who,
        findingIndex,
        key,
        ...(told ? { told } : {}),
        kind: failed ? "booking_failed" : "never_made",
        schedule: failed ? SCHEDULE_WORDS.bookingFailed : SCHEDULE_WORDS.neverMade,
        ...(urgency ? { urgency } : {}),
        calledAtMs,
        ...(visit ? { visit } : {}),
      });
      counts.needCallback++;
    });
  }

  // A transfer the agent promised and the call never made leaves the caller waiting just the same.
  for (const report of reports) {
    const callId = report.callId;
    const patient = patientName(report);
    const phone = meta?.[callId]?.phone;
    const patientKey = patientIdentity(report);
    const who = { callId, ...(patient ? { patient } : {}), ...(patientKey ? { patientKey } : {}), ...(phone ? { phone } : {}) };
    // One row for the call, however many times the agent said it: the patient is waiting on one transfer.
    // Only a finding about words ("I'm transferring you") counts: a call that read `transfer_call()` aloud may well have transferred.
    const findings = report.results.find((r) => r.contract === "transfer_kept")?.findings ?? [];
    const findingIndex = findings.findIndex((f) => f.result === "violated" && report.detections.some((d) => d.cls === "transfer" && f.said.includes(d.seq)));
    if (findingIndex === -1) continue;
    const key = rowKey(callId, findingIndex, "transfer_kept");
    if (desk?.isClosed?.(key)) continue;
    rows.push({ ...who, findingIndex, key, schedule: SCHEDULE_WORDS.transferNotMade, kind: "transfer_not_made", calledAtMs: report.evidence.callStartMs });
    counts.needCallback++;
  }

  rows.sort(compareRows);
  couldntCheck.sort(compareRows);
  const firstVisit = rows.find((r) => r.visit)?.visit;
  cantTell.sort(compareRows);
  doctorUnconfirmed.sort(compareRows);
  return { rows, couldntCheck, cantTell, doctorUnconfirmed, counts, checkedAtMs, ...(firstVisit ? { firstVisit } : {}) };
}
