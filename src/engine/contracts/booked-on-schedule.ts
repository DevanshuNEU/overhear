// Contract 6, booked_on_schedule (OVE-113): when the agent told the caller they are booked, is the booking on the
// practice schedule? The claim is a completion claim that promise_backed pairs (pairClaim, the same rule) to a
// successful change by a tool the policy marks as booking (kind book) or holding (hold: true). One finding per claim.
//
// The rules run in this order, and the first that applies decides:
//  1 only holds backed the claim: violated, a hold is not a booking.
//  2 the tool result has no value at the tool's recordId path: unverified, no_record_id.
//  3 no by_id read of that record (at or before asOfMs): unverified, schedule_not_read.
//  4 the call's end is unknown: unverified, schedule_pending.
//  5 the latest by_id read could not be read: unverified, schedule_read_failed. Never "missing".
//  6 the latest read says absent but was made before the call's end plus the settle time: unverified, schedule_pending.
//  7 to 10 absent after settling: the record's history decides. No events at all: violated, "Told booked. Not on the
//    schedule." Deleted during the call: violated. Deleted after: unverified, changed_after_call. History not read or
//    not readable: unverified, schedule_read_failed.
//  11 found, but made before the call started: unverified, old_record_id.
//  12 found, but for a different patient than the booking tool's: unverified, patient_uncertain.
//  13 found, but not holding a slot: violated when the schedule's clock is verified and it changed by the call's end
//     plus two minutes; otherwise unverified.
//  14 found, active, with another active appointment for the patient that day: violated, a duplicate.
//  15 found, active, at a different start than the booking or the agent's words: violated only when the clock is
//     verified and the zone agrees; otherwise unverified on time alone, schedule_zone_doubt.
//  16 otherwise: passed.
//
// Absence (rule 9) needs no time zone and no reading of speech, so it is the most trustworthy finding. Time is data:
// asOfMs and the call's start and duration come in with the evidence, never from a clock.
import { SCHEDULE_GAPS, type FieldCheck, type Finding, type GapCode, type Item, type ScheduleClock } from "@/report/schema";
import { committedDetails, type ToolUse } from "../committed";
import { readPath } from "../paths";
import { toolPolicy } from "../policy";
import { isBookOrHold, recordRef } from "../schedule-refs";
import { SCHEDULE_CAUSE, scheduleAbsentText, scheduleDeletedText, scheduleDuplicateText, scheduleGapDetail, scheduleHoldText, scheduleInactiveText, schedulePassedText, scheduleTimeText } from "../schedule-wording";
import { isOdTimeError, offsetAgrees, parseOdTime, wallToInstants } from "../schedule-time";
import { fieldCheck, formatValue, spokenValues, toLocal, type MatchContext } from "../spoken";
import { REASONS, describeGap, formatTime, unverifiedText, type GapText } from "../wording";
import { gapsTouching, worst, type Contract, type ContractContext } from "./common";
import { judgedClaims, pairClaim } from "./promise-backed";

type Read = Extract<Item, { kind: "schedule_read" }>;
type Row = NonNullable<Read["row"]>;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** A record made this long before the call started is old, whatever the clock. With a verified clock the margin is one minute. */
const OLD_MARGIN_UNVERIFIED = DAY;
const OLD_MARGIN_VERIFIED = MINUTE;
/** A schedule change this long after the call's end still counts as made during it: the schedule's own stamp lags. */
const CHANGE_GRACE = 2 * MINUTE;

export const bookedOnSchedule: Contract = (ctx) => {
  const schedule = ctx.schedule;
  const config = ctx.policy.schedule;
  if (!schedule || !config) return { contract: "booked_on_schedule", result: "not_applicable", findings: [] };
  // A read made after the instant the call was judged at is not evidence yet.
  // A read made before the call started cannot show what the call did.
  const callStart = ctx.ev.callStartMs;
  const reads = ctx.ev.items.filter((it): it is Read => it.kind === "schedule_read" && it.readAtMs <= schedule.asOfMs && (callStart === null || it.readAtMs >= callStart));

  const seen = new Set<string>();
  const findings: Finding[] = [];
  for (const { seq, claims } of judgedClaims(ctx)) {
    for (const claim of claims) {
      // A cancellation, an update and a notification are not a promise that something is on the schedule.
      if (claim.kind !== undefined && claim.kind !== "book" && claim.kind !== "reschedule") continue;
      const { backing, unordered } = pairClaim(ctx, seq, claim);
      const use = bookingOf(ctx, backing, claim.kind, seq, unordered);
      if (!use) continue;
      const key = `${seq}:${use.toolCallId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push(judge({ ctx, seq, quote: claim.quote, use, unordered, reads, asOfMs: schedule.asOfMs, config }));
    }
  }
  return { contract: "booked_on_schedule", result: worst(findings.map((f) => f.result)), findings };
};

/**
 * The booking that backs a claim. The claim must pair (pairClaim) to a booking-kind tool, and then every booking-kind
 * tool whose result worked before the claim is looked at, not just the latest: a hold placed after a real booking does
 * not stand in for it. The latest real booking is judged. With only holds, a claim that says it booked (book or
 * reschedule) is judged as a hold (rule 1); a kindless claim ("you're all set") is skipped, since a hold may be all
 * that was promised. Anything else (a failed change, a cancellation) is promise_backed's business, not this rule's.
 */
function bookingOf(ctx: ContractContext, backing: ToolUse[] | undefined, kind: string | undefined, seq: number, unordered: boolean): ToolUse | null {
  if (!(backing ?? []).some((c) => isBookOrHold(toolPolicy(ctx.policy, c.tool)))) return null;
  const worked = ctx.changes
    .filter((c) => isBookOrHold(toolPolicy(ctx.policy, c.tool)) && c.ok === true && c.resultSeq !== null && (unordered || c.resultSeq < seq))
    .sort((a, b) => a.callSeq - b.callSeq);
  const real = worked.filter((c) => toolPolicy(ctx.policy, c.tool)?.hold !== true).at(-1);
  if (real) return real;
  return kind === "book" || kind === "reschedule" ? (worked.at(-1) ?? null) : null;
}

interface Input {
  ctx: ContractContext;
  seq: number;
  quote: string;
  use: ToolUse;
  unordered: boolean;
  reads: Read[];
  asOfMs: number;
  config: NonNullable<ContractContext["policy"]["schedule"]>;
}

function judge(input: Input): Finding {
  const { ctx, seq, quote, use, reads, config } = input;
  const { ev } = ctx;
  const resultSeq = use.resultSeq!;
  const time = formatTime(seq, ev);
  const base = { said: [seq], asked: [], fields: [] as FieldCheck[] };
  const tp = toolPolicy(ctx.policy, use.tool);

  const did = (...more: number[]) => [...new Set([resultSeq, ...more])].sort((a, b) => a - b);
  const violated = (text: string, seqs: number[], fields: FieldCheck[] = []): Finding => ({ ...base, fields, result: "violated", text, did: seqs, gaps: [] });
  const passed = (text: string, seqs: number[]): Finding => ({ ...base, result: "passed", text, did: seqs, gaps: [] });
  /** An unverified finding that names its gap: the gap joins the evidence (once), so the finding can cite it. */
  const unverified = (code: GapCode, cause: GapText, seqs: number[], fields: FieldCheck[] = []): Finding => {
    const detail = scheduleGapDetail(cause);
    if (!ev.gaps.some((g) => g.code === code && g.detail === detail && g.seqs.join() === seqs.join())) ev.gaps.push({ code, detail, seqs, tool: use.tool });
    return { ...base, fields, result: "unverified", text: unverifiedText("booked_on_schedule", [cause]), did: seqs, gaps: [code] };
  };

  // A gap in the record's own evidence (not the schedule's) makes a finding unverified, as for every contract. A booking
  // detail the record can't resolve says nothing about whether the booking is on the schedule.
  const touching = gapsTouching(ev, "booked_on_schedule", [seq, use.callSeq, resultSeq]).filter(
    (g) => !(SCHEDULE_GAPS as readonly GapCode[]).includes(g.code) && g.code !== "unresolved_committed_detail",
  );
  if (touching.length > 0) {
    const causes = touching.map((g) => describeGap(g, { tool: use.tool }));
    return { ...base, result: "unverified", text: unverifiedText("booked_on_schedule", causes), did: did(), gaps: [...new Set(touching.map((g) => g.code))] };
  }
  // With no order in the record, "before the claim" means nothing, so the claim can't be paired with the booking.
  if (input.unordered) return { ...base, result: "unverified", text: unverifiedText("booked_on_schedule", [REASONS.order_unknown]), did: did(), gaps: [] };

  // 1. A hold is not a booking.
  if (tp?.hold === true) return violated(scheduleHoldText(time, quote, use.tool), did());

  // 2. No record id to look up.
  const ref = recordRef(ctx.policy, use);
  if (ref === null) return unverified("no_record_id", describeGap({ code: "no_record_id", tool: use.tool }), did());

  // 3. No read of that record.
  const mine = reads.filter((r) => r.via === "by_id" && r.ref === ref && r.forSeq === resultSeq).sort((a, b) => a.readAtMs - b.readAtMs || a.seq - b.seq);
  const latest = mine.at(-1);
  if (!latest) return unverified("schedule_not_read", describeGap({ code: "schedule_not_read", tool: use.tool }), did());
  const withRead = did(latest.seq);

  // 4. The call's end is unknown, so "settled" can't be told.
  const start = ev.callStartMs;
  const length = ev.callFields.duration_ms;
  if (start === null || typeof length !== "number") return unverified("schedule_pending", SCHEDULE_CAUSE.call_end_unknown(), withRead);
  const callEnd = start + length;

  // 5. A read that failed is not "missing".
  if (latest.outcome === "could_not_read") return unverified("schedule_read_failed", SCHEDULE_CAUSE.read_failed(latest.reason ?? "unexpected_status"), withRead);

  // 6. Not there yet, but the schedule had not had time to settle.
  if (latest.outcome === "absent" && latest.readAtMs < callEnd + config.settleMs) {
    return unverified("schedule_pending", SCHEDULE_CAUSE.pending(ref, config.settleMs), withRead);
  }

  const verified = latest.clock === "offset_verified";
  // A later successful change in this call (a move, an update, a cancellation, a rebooking) can explain a record that no
  // longer looks as the claim said, so it never makes this claim violated.
  const laterChange = ctx.changes.some((c) => c.ok === true && c.callSeq > resultSeq && c.toolCallId !== use.toolCallId);
  const changedInCall = () => unverified("changed_after_call", SCHEDULE_CAUSE.changed_in_call(ref), withRead);

  // 7 to 10. Absent after settling: the record's history says whether it was ever made, and when it went.
  if (latest.outcome === "absent") {
    const history = latest.history;
    if (history.status === "not_read") return unverified("schedule_read_failed", SCHEDULE_CAUSE.history_not_read(ref), withRead);
    if (history.status === "could_not_read") return unverified("schedule_read_failed", SCHEDULE_CAUSE.history_failed(ref, history.reason), withRead);
    if (history.deletedAtMs !== null) {
      const at = history.deletedAtMs;
      // With an unverified clock the stamp can be hours out, so only a gap wider than a day tells which side of the call's end it is on.
      const after = verified ? at > callEnd : at > callEnd + DAY;
      const during = verified ? at <= callEnd : at < callEnd - DAY;
      if (after) return unverified("changed_after_call", SCHEDULE_CAUSE.removed_after_call(ref), withRead);
      if (during) return laterChange ? changedInCall() : violated(scheduleDeletedText(time, quote, ref), withRead);
      return unverified("schedule_zone_doubt", SCHEDULE_CAUSE.removed_time_doubt(ref), withRead);
    }
    // Events but no delete: the record was made and is gone, and nothing says when. Never "never made".
    if (history.events > 0) return unverified("changed_after_call", SCHEDULE_CAUSE.removed_when_unknown(ref), withRead);
    // The record was seen before (by id or in a day listing), so "never made" is not what the history says.
    if (reads.some((r) => r.ref === ref && r.outcome === "found")) return unverified("changed_after_call", SCHEDULE_CAUSE.removed_when_unknown(ref), withRead);
    return violated(scheduleAbsentText(time, quote, ref), withRead);
  }

  // Found. The schema gives a found read its row.
  const row = latest.row!;

  // 11. Made before the call started: an id the tool looked up, not one it made.
  const madeAt = row.createdAtMs;
  if (madeAt !== null && madeAt < start - (verified ? OLD_MARGIN_VERIFIED : OLD_MARGIN_UNVERIFIED)) {
    return unverified("old_record_id", describeGap({ code: "old_record_id", tool: use.tool }), withRead);
  }

  // 12. For the patient the booking tool named? With no recordPatient path in the policy the patient is not checked at all.
  if (tp?.recordPatient !== undefined) {
    const named = readPath(tp.recordPatient, { args: use.args, result: use.result });
    const patient = typeof named === "string" || typeof named === "number" ? String(named) : null;
    if (patient === null || patient !== row.patientRef) return unverified("patient_uncertain", describeGap({ code: "patient_uncertain", tool: use.tool }), withRead);
  }

  // 13. Holding a slot? A status Overhear does not know is never a reason to fail a booking.
  if (row.active === "unknown") return unverified("schedule_read_failed", SCHEDULE_CAUSE.unknown_status(ref, row.status), withRead);
  if (!holdsSlot(row, config.activeStatuses)) {
    if (verified && row.changedAtMs !== null && row.changedAtMs <= callEnd + CHANGE_GRACE) {
      if (laterChange) return changedInCall();
      return violated(scheduleInactiveText(time, quote, ref, row.status), withRead);
    }
    return verified
      ? unverified("changed_after_call", SCHEDULE_CAUSE.inactive_later(ref, row.status), withRead)
      : unverified("schedule_zone_doubt", SCHEDULE_CAUSE.inactive_zone(ref, row.status), withRead);
  }

  // 14. Another active appointment for the same patient at the same start, made in this call too. An older visit, or one
  // made outside the call, is the practice's own and says nothing about this booking.
  if (row.startLocal !== null) {
    const latestByRow = new Map<string, Read>();
    for (const r of reads.filter((x) => x.forSeq === resultSeq && x.outcome === "found" && x.row !== null).sort((a, b) => a.readAtMs - b.readAtMs || a.seq - b.seq)) {
      latestByRow.set(r.row!.id, r);
    }
    const twins = [...latestByRow.values()].filter(
      (r) =>
        r.row!.id !== row.id &&
        r.clock === "offset_verified" &&
        r.row!.patientRef === row.patientRef &&
        holdsSlot(r.row!, config.activeStatuses) &&
        r.row!.startLocal === row.startLocal &&
        r.row!.createdAtMs !== null &&
        r.row!.createdAtMs >= start - OLD_MARGIN_VERIFIED &&
        r.row!.createdAtMs <= callEnd + CHANGE_GRACE,
    );
    if (twins.length > 0) {
      const day = row.startLocal.slice(0, 10);
      return violated(scheduleDuplicateText(time, quote, twins.length + 1, formatValue("date", day, config.practiceTz, true)), did(latest.seq, ...twins.map((r) => r.seq)));
    }
  }

  // 15. The start the schedule holds against the booking's and the agent's own words.
  const compared = compareStart(ctx, input, row);
  if (compared.compared && row.startLocal === null) return unverified("schedule_zone_doubt", SCHEDULE_CAUSE.start_missing(ref), withRead);
  if (compared.differs.length > 0) {
    const rows = compared.differs.flatMap((d) => (d.check ? [d.check] : []));
    if (zoneIsTrusted(row, latest.clock, config.practiceTz)) {
      if (laterChange) return changedInCall();
      const first = compared.differs[0];
      return violated(scheduleTimeText(time, quote, first.expected, first.onSchedule), withRead, rows);
    }
    return unverified("schedule_zone_doubt", SCHEDULE_CAUSE.time_zone_doubt(ref), withRead, rows);
  }

  // 16. On the schedule, active, for the right patient, at the right time.
  const shown = row.startLocal ? formatValue("datetime", `${row.startLocal.slice(0, 10)}T${row.startLocal.slice(11, 16)}`, config.practiceTz, true) : null;
  return passed(schedulePassedText(time, quote, ref, shown), withRead);
}

/** Does the row hold a slot? Only active true does ("unknown" is judged before this), and a status the policy's activeStatuses leaves out does not. */
function holdsSlot(row: Row, activeStatuses: string[] | undefined): boolean {
  if (row.active !== true) return false;
  return activeStatuses === undefined || activeStatuses.includes(row.status);
}

const isWhen = (type: FieldCheck["type"]): boolean => type === "date" || type === "time" || type === "datetime";

/** One way the schedule's start differs from the booking: what was told or committed, and what the schedule holds. */
interface StartDifference {
  expected: string;
  onSchedule: string;
  /** The field row, only for what the agent said: the tool's own value is not something the agent "said". */
  check?: FieldCheck;
}

/**
 * The words of the paired claim, and the booking tool's values for the policy's startFields, held against the
 * schedule's start as wall time in the practice's zone. Only the paired claim's own sentence is read: another sentence in
 * the same turn may be about another appointment. Only startFields are compared (a date of birth is a date field too);
 * with none set the tool's values are not compared. compared is true when anything was there to compare, even with no
 * start on the schedule.
 */
function compareStart(ctx: ContractContext, input: Input, row: Row): { differs: StartDifference[]; compared: boolean } {
  const { ev } = ctx;
  const tz = input.config.practiceTz;
  const date = row.startLocal?.slice(0, 10);
  const hm = row.startLocal?.slice(11, 16);
  const differs: StartDifference[] = [];
  let compared = false;

  const details = committedDetails(ev, ctx.policy, input.use);
  for (const field of input.config.startFields ?? []) {
    const value = details.fields[field];
    const type = details.types[field];
    if (type === undefined || !isWhen(type) || typeof value !== "string") continue;
    const local = toLocal(value, tz, true);
    const wantDate = type === "time" ? undefined : local.date;
    const wantTime = type === "date" ? undefined : local.time;
    if (wantDate === undefined && wantTime === undefined) continue;
    compared = true;
    if (date === undefined || hm === undefined) continue;
    if ((wantDate !== undefined && wantDate !== date) || (wantTime !== undefined && wantTime !== hm)) {
      const onSchedule = type === "date" ? date : type === "time" ? hm : `${date}T${hm}`;
      differs.push({ expected: formatValue(type, value, tz, true), onSchedule: formatValue(type, onSchedule, tz, true) });
    }
  }

  const match: MatchContext = { callStartMs: ev.callStartMs, tz, policyTz: true, otherNames: [] };
  if (spokenValues("datetime", input.quote, match).length > 0) compared = true;
  if (date !== undefined && hm !== undefined) {
    const check = fieldCheck("start", "datetime", input.quote, `${date}T${hm}:00`, match);
    if (check.status === "differs") differs.push({ expected: check.values.join(" or "), onSchedule: check.committed ?? "", check });
  }
  return { differs, compared };
}

/** "+HH:MM" for an offset in minutes. */
function offsetText(minutes: number): string {
  const abs = Math.abs(minutes);
  return `${minutes < 0 ? "-" : "+"}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

/**
 * True only when a time the schedule gave can be trusted as the practice's wall time: its clock is verified, the
 * offset it wrote is the practice zone's offset at that instant, and the wall time names exactly one instant (not the
 * repeated hour of a fall back, nor the missing hour of a spring forward).
 */
function zoneIsTrusted(row: Row, clock: ScheduleClock, tz: string): boolean {
  if (clock !== "offset_verified" || row.startLocal === null || row.startOffsetMinutes === null) return false;
  const od = parseOdTime(`${row.startLocal} ${offsetText(row.startOffsetMinutes)}`);
  if (isOdTimeError(od)) return false;
  return offsetAgrees(tz, od).agrees && wallToInstants(tz, od.wall).length === 1;
}
