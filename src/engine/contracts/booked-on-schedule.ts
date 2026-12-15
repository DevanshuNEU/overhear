// Contract 6, booked_on_schedule (OVE-113): when the agent told the caller they are booked, is the booking on the
// practice schedule? The claim is a completion claim that promise_backed pairs (pairClaim, the same rule) to a
// successful change by a tool the policy marks as booking (kind book) or holding (hold: true). One finding per claim.
//
// The rules run in this order (16, plus 14a), and the first that applies decides:
//  1 only holds backed the claim: violated, a hold is not a booking.
//  2 the tool result has no value at the tool's recordId path: unverified, no_record_id.
//  3 no by_id read of that record (at or before asOfMs): unverified, schedule_not_read.
//  4 the call's end is unknown: unverified, schedule_pending.
//  5 the latest by_id read could not be read: unverified, schedule_read_failed. Never "missing".
//  6 the latest read says absent but was made before the call's end plus the settle time: unverified, schedule_pending.
//  7 to 10 absent after settling: the record's history decides. No events at all: violated, "Told booked. Not on the
//    schedule." Deleted during the call: violated. Deleted after: unverified, changed_after_call. History not read or
//    not readable: unverified, schedule_read_failed.
//  9a absent with no history and no earlier sighting, but a booking made after the call holds a lower record number: the database
//     was reset since. Unverified, schedule_reset, never "never made".
//  11 found, but made before the call started: unverified, old_record_id.
//  12 found, but for a different patient than the booking tool's: unverified, patient_uncertain.
//  13 found, but not holding a slot: violated when the schedule's clock is verified and it changed by the call's end
//     plus two minutes; otherwise unverified.
//  14 found, active, with another active appointment for the patient that day: violated, a duplicate.
//  14a found, active, and the agent's completion sentence names a provider, when the caller gave the practice's provider
//     list at all (schedule.providers; without it this rule does not exist, so a report made before it is judged as
//     before). Violated when the list was read, the sentence names exactly one provider that fits exactly one id, and the
//     row's providerId differs: "Told Dr. Osei. The schedule has Dr. Nair." Unverified, schedule_provider_unknown, when
//     the list was not read or could not be, the name fits no provider or several, two providers were named, or the row
//     has no provider. No provider named: the rule does not apply. It needs no clock or zone, so it comes before the time
//     rule, where a zone doubt would otherwise hide it. It is numbered 14a so the numbers the cases cite stay put. A later
//     change in the call makes a violation unverified (changed_after_call), as for the time. Only a violation stops there: when
//     the provider is merely unconfirmed the start is compared next, and a start that differs is reported in its place. When the
//     start passes, the finding is unverified (schedule_provider_unknown) and says whether the start was compared.
//  15 found, active, at a different start than the booking or the agent's words: violated only when the clock is
//     verified and the zone agrees; otherwise unverified on time alone, schedule_zone_doubt. The row's start is read in
//     schedule.practiceTz, the agent's words and the tool's wall values in policy.timezone (else practiceTz), a tool value
//     with a Z or offset stays an instant, and all are compared as instants to the minute. A wall time in the repeated or
//     missing hour of a zone change, on either side, is unverified, schedule_zone_doubt.
//  16 otherwise: passed.
//
// Absence (rule 9) needs no time zone and no reading of speech, so it is the most trustworthy finding. Time is data:
// asOfMs and the call's start and duration come in with the evidence, never from a clock.
import { SCHEDULE_GAPS, type LaterRecord, type FieldCheck, type Finding, type GapCode, type Item, type ScheduleClock } from "@/report/schema";
import { committedDetails, type ToolUse } from "../committed";
import { readPath } from "../paths";
import { toolPolicy } from "../policy";
import { isBookOrHold, recordRef } from "../schedule-refs";
import { SCHEDULE_CAUSE, scheduleAbsentText, scheduleDeletedText, scheduleDuplicateText, scheduleGapDetail, scheduleHoldText, scheduleInactiveText, schedulePassedText, scheduleProviderText, scheduleTimeText } from "../schedule-wording";
import { isOdTimeError, offsetAgrees, parseOdTime, wallToInstants } from "../schedule-time";
import { fieldCheck, formatValue, parseSpokenDateTimes, providersNamed, spokenValues, toLocal, wallClock, type MatchContext } from "../spoken";
import { REASONS, describeGap, formatTime, providerUnverifiedText, unverifiedText, type GapText } from "../wording";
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

/**
 * True when a booking entered after the call's end holds a lower record number than `ref`. Those bookings come from `later` (what the
 * caller saw) and from found reads of other records in this evidence. Each counts only if its own entry stamp is after the call's end
 * (a day's margin when its clock is not verified). Only plain whole numbers are compared: an id of another shape says nothing.
 * Runs only for the shared test database (schedule.sharedTestDatabase): anywhere else AptNums can be reused or not rise, and a
 * missing record with no history is simply never made.
 */
function resetSince(ref: string, reads: Read[], callEnd: number, later: readonly LaterRecord[]): boolean {
  const n = wholeNumber(ref);
  if (n === null) return false;
  // Each candidate is entered after the call's end by ITS OWN clock: the missing record's clock says nothing about it. A record that
  // was already there before the call ended (an older appointment a later call looked up) proves nothing.
  const seen: LaterRecord[] = reads.flatMap((r) => (r.outcome === "found" && r.row?.createdAtMs != null ? [{ id: r.ref, createdAtMs: r.row.createdAtMs, clock: r.clock }] : []));
  return [...later, ...seen].some((c) => {
    const m = wholeNumber(c.id);
    return m !== null && m < n && c.createdAtMs > callEnd + (c.clock === "offset_verified" ? 0 : DAY);
  });
}

function wholeNumber(id: string): number | null {
  return /^\d{1,15}$/.test(id) ? Number(id) : null;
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
  const unverified = (code: GapCode, cause: GapText, seqs: number[], fields: FieldCheck[] = [], timeConfirmed = false): Finding => {
    const detail = scheduleGapDetail(cause);
    if (!ev.gaps.some((g) => g.code === code && g.detail === detail && g.seqs.join() === seqs.join())) ev.gaps.push({ code, detail, seqs, tool: use.tool });
    return { ...base, fields, result: "unverified", text: code === "schedule_provider_unknown" ? providerUnverifiedText([cause], timeConfirmed) : unverifiedText("booked_on_schedule", [cause]), did: seqs, gaps: [code] };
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
    // 9a. A shared test database can be reset without notice, and a reset wipes records and their history together. Open Dental counts
    // AptNums up, so a booking made after this call that holds a LOWER number proves the counter went back: "never made" cannot be told.
    if (ctx.schedule?.sharedTestDatabase === true && resetSince(ref, reads, callEnd, ctx.schedule.laterRecords ?? [])) return unverified("schedule_reset", SCHEDULE_CAUSE.reset(ref), withRead);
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

  // 14a. The provider the agent named against the provider on the row.
  const provider = checkProvider(ctx, input, row, ref, time);
  // A provider that cannot be matched does not stop the start from being compared: a start that differs is a real failure the doctor
  // question must not hide. Only when the start passes is the doctor left as the open question (see the end of this rule).
  let providerOpen: GapText | null = null;
  if (provider !== null) {
    if (provider.kind === "unverified") providerOpen = provider.cause;
    else return laterChange ? changedInCall() : violated(provider.text, withRead);
  }

  // 15. The start the schedule holds against the booking's and the agent's own words.
  const compared = compareStart(ctx, input, row);
  if (compared.compared && row.startLocal === null) return unverified("schedule_zone_doubt", SCHEDULE_CAUSE.start_missing(ref), withRead);
  // A wall time that names no single instant, on either side, cannot be compared: neither passed nor violated.
  if (compared.doubt) return unverified("schedule_zone_doubt", SCHEDULE_CAUSE.time_zone_doubt(ref), withRead);
  if (compared.differs.length > 0) {
    const rows = compared.differs.flatMap((d) => (d.check ? [d.check] : []));
    if (zoneIsTrusted(row, latest.clock, config.practiceTz)) {
      if (laterChange) return changedInCall();
      const first = compared.differs[0];
      return violated(scheduleTimeText(time, quote, first.expected, first.onSchedule), withRead, rows);
    }
    return unverified("schedule_zone_doubt", SCHEDULE_CAUSE.time_zone_doubt(ref), withRead, rows);
  }

  // The doctor could not be confirmed, and the start was either compared and matched or had nothing to compare.
  if (providerOpen !== null) return unverified("schedule_provider_unknown", providerOpen, withRead, [], compared.compared);

  // 16. On the schedule, active, for the right patient, at the right time.
  // Shown in the zone the agent spoke in, so the sentence reads as the caller heard it.
  const at = rowStart(row, config.practiceTz).ms;
  const spokenAt = at === null ? null : wallText(at, spokenZone(ctx, config));
  const shown = spokenAt !== null ? formatValue("datetime", spokenAt, spokenZone(ctx, config), true) : row.startLocal ? formatValue("datetime", `${row.startLocal.slice(0, 10)}T${row.startLocal.slice(11, 16)}`, config.practiceTz, true) : null;
  return passed(schedulePassedText(time, quote, ref, shown), withRead);
}

/**
 * Rule 14a. Null when it does not apply (the caller gave no provider list, or the agent named no provider) or when the row's
 * provider is the one named. Otherwise the provider named is not the row's (violated), or cannot be checked (unverified).
 * It needs no clock and no time zone, so it holds on an unverified clock too. Violated only when the practice's list was read,
 * the words name exactly one provider and it fits exactly one id, and the row's provider differs. A row's provider that is
 * not on the list is still a different provider, but is named only as "another provider": an id is never printed.
 */
function checkProvider(ctx: ContractContext, input: Input, row: Row, ref: string, time: string): { kind: "violated"; text: string } | { kind: "unverified"; cause: GapText } | null {
  const providers = ctx.schedule?.providers;
  if (providers === undefined) return null;
  const list = providers.status === "read" ? providers.list : [];
  const named = providersNamed(input.quote, list);
  if (named.ids.length === 0 && named.unmapped.length === 0) return null;
  const told = named.said[0] ?? named.unmapped[0];
  if (providers.status === "not_read") return { kind: "unverified", cause: SCHEDULE_CAUSE.provider_list_not_read(told) };
  if (providers.status === "could_not_read") return { kind: "unverified", cause: SCHEDULE_CAUSE.provider_list_failed(told, providers.reason) };
  if (named.ids.length === 0) return { kind: "unverified", cause: SCHEDULE_CAUSE.provider_unmatched(told) };
  if (named.ids.length > 1 || named.unmapped.length > 0) return { kind: "unverified", cause: SCHEDULE_CAUSE.provider_ambiguous(told) };
  if (row.providerId === null) return { kind: "unverified", cause: SCHEDULE_CAUSE.provider_row_missing(ref, told) };
  if (row.providerId === named.ids[0]) return null;
  const onSchedule = list.find((p) => p.id === row.providerId)?.names[0] ?? null;
  return { kind: "violated", text: scheduleProviderText(time, input.quote, told, onSchedule) };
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

/** A value that names an instant: a date and time with a Z or an offset. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;
/** The wall time a schedule row holds: "yyyy-MM-dd HH:mm:ss", in the practice's zone. */
const ROW_WALL = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;
const pad2 = (n: number) => String(n).padStart(2, "0");

/** The zone the agent's words, and the booking tool's wall values, are read in: the policy's, else the practice's. */
const spokenZone = (ctx: ContractContext, config: Input["config"]): string => ctx.policy.timezone ?? config.practiceTz;

/**
 * The instant a row's start names, read in the practice's zone. Null when the row has no readable start, or when the wall
 * time is the repeated hour of a fall back or the missing hour of a spring forward (ambiguous: true then).
 */
function rowStart(row: Row, practiceTz: string): { ms: number | null; ambiguous: boolean } {
  const m = row.startLocal === null ? null : ROW_WALL.exec(row.startLocal);
  if (!m) return { ms: null, ambiguous: false };
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  const instants = wallToInstants(practiceTz, { y, m: mo, d, h, mi, s });
  return { ms: instants.length === 1 ? instants[0] : null, ambiguous: instants.length !== 1 };
}

/** An instant as "yyyy-MM-ddTHH:mm" on the wall in a zone, or null for a zone Intl does not know. */
function wallText(ms: number, tz: string): string | null {
  const w = wallClock(ms, tz);
  return w ? `${w.y}-${pad2(w.m)}-${pad2(w.d)}T${pad2(w.hh)}:${pad2(w.mm)}` : null;
}

/**
 * The words of the paired claim, and the booking tool's values for the policy's startFields, held against the
 * schedule's start as instants. The row's start is a wall time in the practice's zone (practiceTz); the agent's words and
 * the tool's wall values (a date or time with no zone) are read in the policy's zone (policy.timezone, else practiceTz);
 * a tool value that carries a Z or an offset is an instant and stays one. Each is compared in the policy's zone, to the minute.
 * Only the paired claim's own sentence is read: another sentence in the same turn may be about another appointment. Only
 * startFields are compared (a date of birth is a date field too); with none set the tool's values are not compared.
 *
 * compared is true when anything was there to compare, even with no start on the schedule. doubt is true when a wall time
 * on either side names no single instant (the repeated hour of a fall back, the missing hour of a spring forward), so the
 * comparison cannot be trusted either way.
 */
function compareStart(ctx: ContractContext, input: Input, row: Row): { differs: StartDifference[]; compared: boolean; doubt: boolean } {
  const { ev } = ctx;
  const practiceTz = input.config.practiceTz;
  const tz = spokenZone(ctx, input.config);
  const start = rowStart(row, practiceTz);
  const onSchedule = start.ms === null ? null : wallText(start.ms, tz);
  const differs: StartDifference[] = [];
  let compared = false;
  let doubt = false;

  const details = committedDetails(ev, ctx.policy, input.use);
  for (const field of input.config.startFields ?? []) {
    const value = details.fields[field];
    const type = details.types[field];
    if (type === undefined || !isWhen(type) || typeof value !== "string") continue;
    const v = value.trim();
    let instant: number | null = null;
    let wantDate: string | undefined;
    let wantTime: string | undefined;
    if (ISO_INSTANT.test(v)) {
      instant = Date.parse(v.replace(" ", "T"));
      const at = Number.isFinite(instant) ? wallText(instant, tz) : null;
      if (at === null) continue;
      wantDate = type === "time" ? undefined : at.slice(0, 10);
      wantTime = type === "date" ? undefined : at.slice(11, 16);
    } else {
      const local = toLocal(v, tz, true);
      wantDate = type === "time" ? undefined : local.date;
      wantTime = type === "date" ? undefined : local.time;
      if (wantDate !== undefined && wantTime !== undefined) {
        const [y, mo, d] = wantDate.split("-").map(Number);
        const [h, mi] = wantTime.split(":").map(Number);
        const instants = wallToInstants(tz, { y, m: mo, d, h, mi, s: 0 });
        if (instants.length === 1) instant = instants[0];
        else doubt = true;
      }
    }
    if (wantDate === undefined && wantTime === undefined) continue;
    compared = true;
    if (onSchedule === null) continue;
    // A whole start is the same instant to the minute; a date or a time alone is compared as the wall shows it.
    const differing =
      type === "datetime" && instant !== null && start.ms !== null
        ? Math.floor(instant / 60_000) !== Math.floor(start.ms / 60_000)
        : (wantDate !== undefined && wantDate !== onSchedule.slice(0, 10)) || (wantTime !== undefined && wantTime !== onSchedule.slice(11, 16));
    if (differing) {
      const shown = type === "date" ? onSchedule.slice(0, 10) : type === "time" ? onSchedule.slice(11, 16) : onSchedule;
      differs.push({ expected: formatValue(type, value, tz, true), onSchedule: formatValue(type, shown, tz, true) });
    }
  }

  const match: MatchContext = { callStartMs: ev.callStartMs, tz, policyTz: true, otherNames: [] };
  if (spokenValues("datetime", input.quote, match).length > 0) compared = true;
  // A time the agent said that falls in the repeated or missing hour of the spoken zone is not one instant.
  for (const said of parseSpokenDateTimes(input.quote, ev.callStartMs, tz)) {
    if (said.date === undefined || said.time === undefined || !said.ampm) continue;
    const [y, mo, d] = said.date.split("-").map(Number);
    const [h, mi] = said.time.split(":").map(Number);
    if (wallToInstants(tz, { y, m: mo, d, h, mi, s: 0 }).length !== 1) doubt = true;
  }
  // The row's own wall time can be ambiguous in the practice's zone. That only matters when something was to be compared.
  if (start.ambiguous && compared) doubt = true;
  if (onSchedule !== null) {
    const check = fieldCheck("start", "datetime", input.quote, `${onSchedule}:00`, match);
    if (check.status === "differs") differs.push({ expected: check.values.join(" or "), onSchedule: check.committed ?? "", check });
  }
  return { differs, compared, doubt };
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
