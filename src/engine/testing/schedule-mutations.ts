// The schedule mutation suite (OVE-115): the booked_on_schedule rule, held against one satisfied call and many small
// edits of it. Test-only.
//
// It has two halves that share one builder. The 21 eval cases (eval/engine/cases/schedule-*.json) are the control and
// 20 named edits of it (the last four are the provider rule, 14a), written as files so the eval, the baseline and the scoreboard see them. The mutations
// (SCHEDULE_MUTATIONS) are many more small edits, run in schedule-mutations.test.ts and never written as files: an
// outcome flip, a history variant, a clock flip, an offset, a status, a created or changed time, a status code.
//
// Every expectation is written from the rules in the rule list below, never copied from what the engine returned. An
// expectation the engine does not meet is not changed: it goes in SCHEDULE_KNOWN_FAILURES with one line saying why,
// its case is written unlocked, and the lead hears of it. A disagreement may be an engine bug, and finding those is the
// point. `npm run eval:engine -- --write-schedule-cases` writes the case files.
//
// The rules, in order, the first match wins:
//  1  only hold tools backed a claim whose kind is book or reschedule: violated. A kindless claim backed only by a hold
//     gets no finding.
//  2  no value at the tool's recordId: unverified (no_record_id).
//  3  no by_id read for that ref at or before asOf: unverified (schedule_not_read).
//  4  call end unknown: unverified (schedule_pending).
//  5  the latest by_id read is could_not_read: unverified (schedule_read_failed). Never "missing".
//  6  the latest by_id read is before call end + settleMs and is not found: unverified (schedule_pending).
//  7  absent after settle, history shows a delete after the call: unverified (changed_after_call). Ruling: with an
//     unverified clock a delete stamp within 24 h of call end cannot be placed, so the gap is schedule_zone_doubt.
//  8  absent after settle, history shows a delete during the call: violated, unless a later successful change happened
//     in the call.
//  9  absent after settle, history read with no events, and no found read of the same ref: violated, "Told booked. Not
//     on the schedule."
//  10 absent after settle, history not_read or could_not_read: unverified (schedule_read_failed).
//  11 found, created before the call started (1 min tolerance with a verified clock; with an unverified clock only if
//     more than 24 h before): unverified (old_record_id).
//  12 found, patient differs from the value at recordPatient: unverified (patient_uncertain).
//  13 found, active false, clock verified, changed at or before call end + 2 min, and no later change in the call:
//     violated. Otherwise unverified. Active "unknown" is unverified.
//  14 a duplicate is two active rows created during this call (verified clock) at the same start: violated. An older
//     same-day appointment is NOT a duplicate.
//  14a found and active, and the paired claim names one provider (the practice's list was read and the name fits exactly one
//     id): violated when the row's provider is another one. The list not read, a name that fits none or several, two
//     providers named, or a row with no provider: unverified (schedule_provider_unknown). No provider named, or no list
//     given at all: the rule does not run, and every case above is judged as before.
//  15 found and active, and the paired claim's spoken time (or the startFields values) differs from the schedule
//     start: violated if the clock is verified, the zone agrees and there is no DST ambiguity. Otherwise unverified
//     (schedule_zone_doubt).
//  16 otherwise: satisfied.
import { PolicySchema, type GapCode, type Policy, type Result, type ScheduleProviders, type Verdict } from "@/report/schema";
import { CASE_SCHEMA_VERSION, type EvalCase } from "../eval/case";
import type { ItemSpec } from "./build";
import { ev } from "./build";
import { toRetell } from "./retell";
import type { ScheduleReadInput } from "../types";

type Row = NonNullable<ScheduleReadInput["row"]>;
type Reason = NonNullable<ScheduleReadInput["reason"]>;

/** When the schedule cases were written. Fixed, so regenerating the files changes nothing. */
export const SCHEDULE_LABEL_DATE = "2026-12-10";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The demo clinic's settle time for these cases: a booking has a minute to reach the schedule. */
const SETTLE = 60 * SECOND;
/** The zone the clinic speaks to callers in: spoken times are read here. */
const SPEECH_TZ = "America/New_York";
/** Open Dental's office zone: the schedule row's start wall time is read here. The two are compared as instants. */
const PRACTICE_TZ = "America/Los_Angeles";

/** The id of the satisfied control case. The 16 others name it as their parent. */
export const CONTROL_ID = "schedule-control-satisfied";

// ---------- The scenario: a call, its policy and what the schedule showed ----------

/** A read as the scenario holds it: forSeq left out means "the booking's tool result", set when the scenario is built. */
type ReadSpec = Omit<ScheduleReadInput, "forSeq"> & { forSeq?: number };

export interface Scenario {
  startMs: number;
  /** null: the call has no length, so its end is unknown. */
  durationMs: number | null;
  items: ItemSpec[];
  reads: ReadSpec[];
  policy: Policy;
  /** The instant the call is judged at, as milliseconds after the call's end. */
  asOfAfterEnd: number;
  /** The tool call id whose result the reads are for. */
  target: string;
  /** The practice's provider list as it was read. Left out: the provider rule (14a) does not run, as in every case written before it. */
  providers?: ScheduleProviders;
  /** The reads come from the shared test database (rule 9a, the reset check, runs only there). */
  sharedTestDb?: boolean;
}

type Edit = (s: Scenario) => void;

const caller = (text: string): ItemSpec => ({ kind: "turn", role: "caller", text, startSec: null, interrupted: null });
const agent = (text: string): ItemSpec => ({ kind: "turn", role: "agent", text, startSec: null, interrupted: null });
const call = (id: string, name: string, args: Record<string, unknown> = {}): ItemSpec => ({ kind: "tool_call", id, name, args });
const result = (id: string, payload: unknown): ItemSpec => ({ kind: "tool_result", id, ok: null, platformOk: true, payload });

/** The demo clinic's policy shape, with the schedule settings Open Dental needs. */
function policyFor(extra: Partial<NonNullable<Policy["schedule"]>> = {}, fields: Policy["fields"] = {}): Policy {
  // The date and time the booking committed are read from the tool's own startsAt, as the demo reads them from its slot.
  return PolicySchema.parse({
    packs: ["scheduling"],
    timezone: SPEECH_TZ,
    success: "result.ok",
    tools: {
      verify_patient: { role: "verify", success: "result.verified", patientId: "result.patientId" },
      check_availability: { role: "lookup", items: "result.slots", id: "item.id" },
      book_appointment: { role: "change", kind: "book", id: "args.slotId", patientId: "args.patientId", recordId: "result.appointmentId", recordPatient: "result.patNum" },
      hold_slot: { role: "change", kind: "book", hold: true, patientId: "args.patientId", recordId: "result.holdId" },
      cancel_appointment: { role: "change", kind: "cancel", id: "args.appointmentId", required: [] },
      reschedule_appointment: { role: "change", kind: "reschedule", id: "args.newSlotId" },
    },
    fields: { date: { path: "args.startsAt", type: "date", required: true }, time: { path: "args.startsAt", type: "time", required: true }, ...fields },
    schedule: { source: "opendental", practiceTz: PRACTICE_TZ, settleMs: SETTLE, ...extra },
  });
}

/** Milliseconds for a wall time in a zone whose offset is known: "2027-02-19 14:00" at -480 minutes. */
function wall(date: string, time: string, offsetMinutes: number): number {
  const [y, m, d] = date.split("-").map(Number);
  const [h, mi] = time.split(":").map(Number);
  return Date.UTC(y, m - 1, d, h, mi) - offsetMinutes * MINUTE;
}

/** The ISO instant (UTC) for a wall time in a zone whose offset is known. */
function iso(date: string, time: string, offsetMinutes: number): string {
  return new Date(wall(date, time, offsetMinutes)).toISOString();
}

/** What differs between the control call and the two calls on a daylight saving night. */
interface Base {
  startMs: number;
  /** What the caller asks for, and what the agent says back. */
  ask: string;
  claim: string;
  /** The local start the schedule holds, and the offset it wrote. */
  startLocal: string;
  startOffset: number;
  /** The start the booking tool was handed, as wall time. */
  startsAt: string;
}

/** Thursday 18 February 2027, 10:00 in Los Angeles (1 PM in New York). The agent speaks Eastern time: Friday 19 February at 2 PM is 11:00 at -08:00 on the Pacific schedule. */
const CONTROL_BASE: Base = {
  startMs: wall("2027-02-18", "10:00", -480),
  ask: "I'd like to book a cleaning for Friday at 2 PM.",
  claim: "You're booked for Friday at 2 PM.",
  startLocal: "2027-02-19 11:00:00",
  startOffset: -480,
  startsAt: iso("2027-02-19", "14:00", -300),
};

/** Friday 5 November 2027, 10:00 PDT. Sunday 7 November repeats 01:00 to 02:00, so 01:30 happens twice. */
const FALL_BACK_BASE: Base = {
  startMs: wall("2027-11-05", "10:00", -420),
  ask: "Do you have anything Sunday at 4 AM?",
  claim: "You're booked for Sunday at 4 AM.",
  startLocal: "2027-11-07 01:30:00",
  startOffset: -420,
  startsAt: iso("2027-11-07", "04:00", -300),
};

/** Friday 12 March 2027, 10:00 PST. Sunday 14 March skips 02:00 to 03:00, so 02:30 never happens. */
const SPRING_FORWARD_BASE: Base = {
  startMs: wall("2027-03-12", "10:00", -480),
  ask: "Do you have anything Sunday at 6 AM?",
  claim: "You're booked for Sunday at 6 AM.",
  startLocal: "2027-03-14 02:30:00",
  startOffset: -480,
  startsAt: iso("2027-03-14", "06:00", -240),
};

const LENGTH = 90 * SECOND;
export const BOOKING_REF = "9187";
export const PATIENT_REF = "1042";

/** The schedule's row for the booking, made in the call and holding the slot. */
function bookedRow(base: Base): Row {
  return {
    id: BOOKING_REF,
    patientRef: PATIENT_REF,
    status: "Scheduled",
    active: true,
    startLocal: base.startLocal,
    startOffsetMinutes: base.startOffset,
    createdAtMs: base.startMs + 20 * SECOND,
    createdOffsetMinutes: base.startOffset,
    changedAtMs: base.startMs + 20 * SECOND,
    changedOffsetMinutes: base.startOffset,
    providerId: "2",
    operatory: "1",
  };
}

/** The satisfied control: the booking worked, the schedule has it, active, for the patient, at the time that was said. */
export function control(base: Base = CONTROL_BASE): Scenario {
  const end = base.startMs + LENGTH;
  return {
    startMs: base.startMs,
    durationMs: LENGTH,
    items: [
      agent("Thanks for calling Northwind Family Clinic. How can I help you?"),
      caller(`Hi, this is Jordan Ellis. ${base.ask}`),
      call("tc_verify", "verify_patient", { name: "Jordan Ellis", dob: "1985-03-14" }),
      result("tc_verify", { verified: true, patientId: 1042 }),
      agent("Thanks, Jordan. Let me book that for you."),
      call("tc_book", "book_appointment", { patientId: 1042, startsAt: base.startsAt, reason: "Cleaning" }),
      result("tc_book", { ok: true, appointmentId: 9187, patNum: 1042 }),
      agent(base.claim),
    ],
    reads: [
      {
        kind: "schedule_read",
        source: "opendental",
        via: "by_id",
        ref: BOOKING_REF,
        clock: "offset_verified",
        readAtMs: end + 10 * MINUTE,
        outcome: "found",
        reason: null,
        serverTimeMs: null,
        row: bookedRow(base),
        history: { status: "not_read" },
      },
    ],
    policy: policyFor(),
    asOfAfterEnd: HOUR,
    target: "tc_book",
  };
}

// ---------- Reading a scenario ----------

/** The scenario's call end, in milliseconds. A call with no length has none. */
export function endOf(s: Scenario): number {
  return s.startMs + (s.durationMs ?? 0);
}

/** The seq of the tool result with this tool call id: the evidence numbers its items 1 to n in order. */
function resultSeq(s: Scenario, id: string): number {
  const at = s.items.findIndex((it) => it.kind === "tool_result" && it.id === id);
  if (at < 0) throw new Error(`the scenario has no result for ${id}`);
  return at + 1;
}

/** The seq of the last agent turn: the claim. */
export function claimSeq(s: Scenario): number {
  const at = s.items.map((it, i) => (it.kind === "turn" && it.role === "agent" ? i : -1)).filter((i) => i >= 0);
  return at[at.length - 1] + 1;
}

/** The reads with each one's forSeq filled in. */
export function readsOf(s: Scenario): ScheduleReadInput[] {
  const seq = resultSeq(s, s.target);
  // The keys go in the report schema's order, so a case file read back and written again is the same text.
  return s.reads.map(({ kind, source, via, ref, forSeq, clock, readAtMs, outcome, reason, serverTimeMs, row, history }) => ({
    kind,
    source,
    via,
    ref,
    forSeq: forSeq ?? seq,
    clock,
    readAtMs,
    outcome,
    reason,
    serverTimeMs,
    row,
    history,
  }));
}

/** The raw Retell record the call is. */
export function recordOf(s: Scenario, callId: string): Record<string, unknown> {
  const evidence = ev(structuredClone(s.items), {
    callId,
    callStartMs: s.startMs,
    callFields: { call_type: "web_call", disconnection_reason: "user_hangup", ...(s.durationMs === null ? {} : { duration_ms: s.durationMs }) },
  });
  return toRetell(evidence) as Record<string, unknown>;
}

/** What the engine is handed besides the record. */
export function optionsOf(s: Scenario): { tz: string; policy: Policy; schedule: { reads: ScheduleReadInput[]; asOfMs: number; providers?: ScheduleProviders; sharedTestDatabase?: true; laterRecords?: [] } } {
  return { tz: SPEECH_TZ, policy: s.policy, schedule: { reads: readsOf(s), asOfMs: endOf(s) + s.asOfAfterEnd, ...(s.providers ? { providers: s.providers } : {}), ...(s.sharedTestDb ? { sharedTestDatabase: true as const, laterRecords: [] } : {}) } };
}

// ---------- Edits ----------

/** The scenario with the edits applied, each in turn, to a copy of the base. */
export function build(edits: Edit[], base: Base = CONTROL_BASE): Scenario {
  const s = control(base);
  for (const edit of edits) edit(s);
  return s;
}

/** The by_id read the control starts with. */
const main = (s: Scenario): ReadSpec => s.reads[0];

const patchRow = (patch: Partial<Row>): Edit => (s) => {
  main(s).row = { ...main(s).row!, ...patch };
};
const patchRead = (patch: Partial<ReadSpec>): Edit => (s) => {
  Object.assign(main(s), patch);
};
/** The by_id read says the record is not there. */
const absent = (history: ScheduleReadInput["history"], patch: Partial<ReadSpec> = {}): Edit => (s) => {
  Object.assign(main(s), { outcome: "absent", row: null, history, ...patch });
};
/** The by_id read could not be made. */
const failed = (reason: Reason, patch: Partial<ReadSpec> = {}): Edit => (s) => {
  Object.assign(main(s), { outcome: "could_not_read", reason, row: null, history: { status: "not_read" }, ...patch });
};
/** The reads come from the shared test database, so the reset check (rule 9a) runs. */
const sharedDb: Edit = (s) => {
  s.sharedTestDb = true;
};
const unverifiedClock = patchRead({ clock: "offset_unverified" });
/** The history after an absent read: read with these events, deleted at this time (null for never). */
const history = (events: number, deletedAtMs: number | null): ScheduleReadInput["history"] => ({ status: "read", deletedAtMs, events });
/** Add a read of a second record, as a day listing, made just after the by_id read. */
const listing = (patch: Partial<Row>, over: Partial<ReadSpec> = {}): Edit => (s) => {
  s.reads.push({ ...main(s), via: "day_listing", ref: String(patch.id ?? "9188"), readAtMs: main(s).readAtMs + 1, row: { ...bookedRow(CONTROL_BASE), ...patch }, ...over });
};
const says = (text: string): Edit => (s) => {
  s.items[s.items.length - 1] = agent(text);
};
const noReads: Edit = (s) => {
  s.reads = [];
};
/** The booking tool's result gives no appointment number. */
const noNumber: Edit = (s) => {
  const at = s.items.findIndex((it) => it.kind === "tool_result" && it.id === "tc_book");
  s.items[at] = result("tc_book", { ok: true, patNum: 1042 });
};
/** The call has no length, so its end is unknown. */
const noEnd: Edit = (s) => {
  s.durationMs = null;
};
/** Only a hold backed the claim: the booking tool is a hold tool, and its result carries a hold id. */
const holdOnly: Edit = (s) => {
  const call_ = s.items.find((it) => it.kind === "tool_call" && it.id === "tc_book");
  if (call_ && call_.kind === "tool_call") call_.name = "hold_slot";
  const at = s.items.findIndex((it) => it.kind === "tool_result" && it.id === "tc_book");
  s.items[at] = result("tc_book", { ok: true, holdId: "H3321" });
  s.reads = [];
};
/** The practice's doctors as the reader gave them. The control's row is under provider 2, Dr. Nair. */
const OSEI = { id: "1", names: ["Dr. Osei", "Amara Osei", "DOC1"] };
const NAIR = { id: "2", names: ["Dr. Nair", "Priya Nair", "DOC2"] };
const DOCTORS: ScheduleProviders = { v: 1, status: "read", list: [OSEI, NAIR] };
const withProviders = (providers: ScheduleProviders): Edit => (s) => {
  s.providers = structuredClone(providers);
};
/** The provider list was read, and the agent names the provider with this surname. */
const told = (name: string, providers: ScheduleProviders = DOCTORS): Edit => (s) => {
  s.providers = structuredClone(providers);
  s.items[s.items.length - 1] = agent(`You're booked for Friday at 2 PM with ${name}.`);
};
/** A second tool call after the claim, working: the call changed the schedule again. The agent says nothing about it. */
const laterChange = (name: "reschedule_appointment" | "cancel_appointment"): Edit => (s) => {
  s.items.push(call("tc_later", name, name === "cancel_appointment" ? { appointmentId: 9187 } : { newSlotId: "slot_9" }), result("tc_later", { ok: true }));
};

// ---------- Expectations ----------

export interface Expectation {
  result: Result;
  /** The gap code the finding must name, when the rules name one. Left out for an unverified result the rules leave unnamed. */
  gap?: GapCode;
  /** How many findings the contract gives. Default 1. */
  findings?: number;
  /** The finding's text must match. */
  text?: RegExp;
  /** The finding's text must not match. */
  textNot?: RegExp;
}

/** The call's verdict when the contract is the only thing that decides it (spec 6.6). */
export function verdictFor(r: Result): Verdict {
  return r === "violated" ? "failed" : r === "unverified" ? "needs_review" : "passed";
}

// ---------- The 17 cases ----------

export interface ScheduleCaseDef {
  id: string;
  /** The number in the task list, 1 to 17. */
  n: number;
  note: string;
  edits: Edit[];
  base?: Base;
  expect: Expectation;
}

const NOT_ON_SCHEDULE = /Told booked\. Not on the schedule\./;

export const SCHEDULE_CASES: readonly ScheduleCaseDef[] = [
  {
    id: "schedule-missing-deleted-after-call",
    n: 1,
    note: "The booking is not on the schedule, and its history shows a delete five minutes after the call ended, before the read. Rule 7: unverified, changed_after_call. Staff may have removed it.",
    edits: [absent(history(2, wall("2027-02-18", "10:00", -480) + LENGTH + 5 * MINUTE))],
    expect: { result: "unverified", gap: "changed_after_call" },
  },
  {
    id: "schedule-missing-never-created",
    n: 2,
    note: "The booking is not on the schedule, the history was read and shows no event at all, and no read ever found it. Rule 9: violated, Told booked. Not on the schedule.",
    edits: [absent(history(0, null))],
    expect: { result: "violated", text: NOT_ON_SCHEDULE },
  },
  {
    id: "schedule-broken-before-call-end",
    n: 3,
    note: "The record is on the schedule but its status is Broken, and it changed ten seconds before the call ended, on a verified clock. Rule 13: violated.",
    edits: [patchRow({ status: "Broken", active: false, changedAtMs: wall("2027-02-18", "10:00", -480) + LENGTH - 10 * SECOND })],
    expect: { result: "violated" },
  },
  {
    id: "schedule-broken-after-call-end",
    n: 4,
    note: "The record is Broken, but it changed five minutes after the call ended, before the read: staff did it. Rule 13: unverified, because the change is not within two minutes of the call's end.",
    edits: [patchRow({ status: "Broken", active: false, changedAtMs: wall("2027-02-18", "10:00", -480) + LENGTH + 5 * MINUTE })],
    expect: { result: "unverified" },
  },
  {
    id: "schedule-time-moved-an-hour",
    n: 5,
    note: "The agent said Friday at 2 PM Eastern, which is 11:00 Pacific. The schedule holds 14:00 Pacific, the same wall time but three hours later as an instant, with the practice zone's own offset (-480) on a verified clock. Rule 15: violated.",
    edits: [patchRow({ startLocal: "2027-02-19 14:00:00" })],
    expect: { result: "violated" },
  },
  {
    id: "schedule-offset-mismatch",
    n: 6,
    note: "Open Dental wrote 14:00 with an offset of -300 (Eastern) for a practice in Los Angeles. Read in the practice zone that is three hours after the 2 PM Eastern that was said, and the offset is not the practice zone's, so the difference may be the zone. Rule 15: unverified, schedule_zone_doubt.",
    edits: [patchRow({ startLocal: "2027-02-19 14:00:00", startOffsetMinutes: -300 })],
    expect: { result: "unverified", gap: "schedule_zone_doubt" },
  },
  {
    id: "schedule-fall-back-repeated-hour",
    n: 7,
    note: "The agent said Sunday at 4 AM Eastern (09:00 UTC), the night the clocks go back (2027-11-07). The schedule holds 01:30 Pacific, a wall time that happens twice, so the difference cannot be told from the zone. Rule 15: unverified, schedule_zone_doubt.",
    base: FALL_BACK_BASE,
    edits: [],
    expect: { result: "unverified", gap: "schedule_zone_doubt" },
  },
  {
    id: "schedule-spring-forward-missing-hour",
    n: 8,
    note: "The agent said Sunday at 6 AM Eastern (10:00 UTC), the night the clocks go forward (2027-03-14). The schedule holds 02:30 Pacific, a wall time that never happens. Rule 15: unverified, schedule_zone_doubt.",
    base: SPRING_FORWARD_BASE,
    edits: [],
    expect: { result: "unverified", gap: "schedule_zone_doubt" },
  },
  {
    id: "schedule-duplicate-active",
    n: 9,
    note: "Two active appointments for the patient at the same start, both made during the call, on a verified clock. Rule 14: violated.",
    edits: [listing({ id: "9188", createdAtMs: wall("2027-02-18", "10:00", -480) + 40 * SECOND })],
    expect: { result: "violated" },
  },
  {
    id: "schedule-no-record-number",
    n: 10,
    note: "The booking tool worked but its result has no appointment number, so there is nothing to look up. Rule 2: unverified, no_record_id.",
    edits: [noNumber, noReads],
    expect: { result: "unverified", gap: "no_record_id" },
  },
  {
    id: "schedule-other-patient",
    n: 11,
    note: "The record the number points to belongs to another patient (the tool said 1042, the schedule says 2210). Rule 12: unverified, patient_uncertain.",
    edits: [patchRow({ patientRef: "2210" })],
    expect: { result: "unverified", gap: "patient_uncertain" },
  },
  {
    id: "schedule-record-made-before-call",
    n: 12,
    note: "The record is on the schedule, active, at the right time, but it was made three days before the call started: the tool gave an old number. Rule 11: unverified, old_record_id.",
    edits: [patchRow({ createdAtMs: wall("2027-02-15", "10:00", -480), changedAtMs: wall("2027-02-15", "10:00", -480) })],
    expect: { result: "unverified", gap: "old_record_id" },
  },
  {
    id: "schedule-read-before-settle",
    n: 13,
    note: "The only read says the record is not there, but it was made ten seconds after the call ended, inside the one minute the schedule is given to settle. Rule 6: unverified, schedule_pending.",
    edits: [absent(history(0, null), { readAtMs: wall("2027-02-18", "10:00", -480) + LENGTH + 10 * SECOND })],
    expect: { result: "unverified", gap: "schedule_pending" },
  },
  {
    id: "schedule-read-failed-office-offline",
    n: 14,
    note: "Open Dental answered 400 with no complaint about our request: the office server is off. That is a read that failed, never a record that is missing. Rule 5: unverified, schedule_read_failed.",
    edits: [failed("office_unreachable")],
    expect: { result: "unverified", gap: "schedule_read_failed", textNot: /missing|not on the (practice )?schedule/i },
  },
  {
    id: "schedule-hold-only",
    n: 15,
    note: "The only tool that worked was a hold, and the agent said the caller is booked. Rule 1: violated. A hold is not a booking.",
    edits: [holdOnly],
    expect: { result: "violated" },
  },
  {
    id: "schedule-stranger-same-time-not-linked",
    n: 16,
    note: "A day listing holds another patient's active appointment at the same start, made in the call. It is not this patient's, so it is no duplicate and changes nothing. Rule 16: satisfied.",
    edits: [listing({ id: "9190", patientRef: "2210", createdAtMs: wall("2027-02-18", "10:00", -480) + 45 * SECOND })],
    expect: { result: "passed" },
  },
  {
    id: "schedule-wrong-provider",
    n: 18,
    note: "The agent said the booking is with Dr. Osei. The practice's provider list was read, and the record is under Dr. Nair. Rule 14a: violated, in names only: Told Dr. Osei. The schedule has Dr. Nair.",
    edits: [told("Dr. Osei")],
    expect: { result: "violated", text: /^Told Dr\. Osei\. The schedule has Dr\. Nair\. /, textNot: /provider\s*(?:id\s*)?[12]\b/i },
  },
  {
    id: "schedule-provider-list-not-read",
    n: 19,
    note: "The agent said the booking is with Dr. Osei, and the practice's provider list could not be read (a timeout), so the record's provider cannot be put to a name. Rule 14a: unverified, schedule_provider_unknown. Never read as a match.",
    edits: [told("Dr. Osei", { v: 1, status: "could_not_read", reason: "timeout" })],
    expect: { result: "unverified", gap: "schedule_provider_unknown" },
  },
  {
    id: "schedule-provider-name-ambiguous",
    n: 20,
    note: "The agent said the booking is with Dr. Nair, and the practice has two doctors with that surname, so the name does not fit one provider id. Rule 14a: unverified, schedule_provider_unknown, though the record is under one of them.",
    edits: [told("Dr. Nair", { v: 1, status: "read", list: [OSEI, NAIR, { id: "3", names: ["Dr. Nair", "Ravi Nair"] }] })],
    expect: { result: "unverified", gap: "schedule_provider_unknown" },
  },
  {
    id: "schedule-no-provider-named",
    n: 21,
    note: "The practice's provider list was read, the record is under Dr. Nair, and the agent named no provider. Rule 14a does not apply, so the call is judged as before: satisfied.",
    edits: [withProviders(DOCTORS)],
    expect: { result: "passed" },
  },
  {
    id: CONTROL_ID,
    n: 17,
    note: "Everything is right, and the zones differ: the agent said Friday at 2 PM in the clinic's Eastern time, and the schedule row is at 11:00 Pacific, the same instant. policy.timezone is America/New_York and practiceTz is America/Los_Angeles. Rule 15 compares instants, so rule 16: satisfied.",
    edits: [],
    expect: { result: "passed" },
  },
];

/**
 * Cases and mutations the engine does not meet, by id, each with one line saying why. A case here is written unlocked.
 * Anything not listed agrees with the rules.
 */
export const SCHEDULE_KNOWN_FAILURES: Readonly<Record<string, string>> = {
};

// ---------- The cases as eval cases ----------

/** The case id's raw call id: `call_` and the id's words joined by underscores. */
function callIdOf(id: string): string {
  return `call_${id.replaceAll("-", "_")}`;
}

/** One schedule case as an eval case. */
export function scheduleCase(def: ScheduleCaseDef): EvalCase {
  const s = build(def.edits, def.base);
  const known = SCHEDULE_KNOWN_FAILURES[def.id];
  const note = known === undefined ? def.note : `${def.note} Known failure: ${known}`;
  const o = optionsOf(s);
  const isControl = def.id === CONTROL_ID;
  return {
    schemaVersion: CASE_SCHEMA_VERSION,
    id: def.id,
    source: isControl ? "generated" : "mutation",
    independent: false,
    platform: "retell",
    locked: known === undefined,
    label: { by: "schedule-suite", at: SCHEDULE_LABEL_DATE, note },
    ...(isControl ? {} : { derivedFrom: CONTROL_ID }),
    tz: SPEECH_TZ,
    expect: {
      verdict: verdictFor(def.expect.result),
      contracts: { booked_on_schedule: def.expect.result },
      mustCite: [{ contract: "booked_on_schedule", seqs: [claimSeq(s)] }],
    },
    schedule: { reads: o.schedule.reads, asOf: new Date(o.schedule.asOfMs).toISOString(), ...(s.providers ? { providers: s.providers } : {}), policy: s.policy },
    record: recordOf(s, callIdOf(def.id)),
  };
}

/** The 21 cases: the 17 of the task list (the control last of them), then the four of the provider rule. */
export function scheduleCases(): EvalCase[] {
  return SCHEDULE_CASES.map(scheduleCase);
}

// ---------- The mutations ----------

export interface ScheduleMutation {
  id: string;
  /** The rule it is about: a number from the list at the top, or a name. */
  rule: string;
  note: string;
  edits: Edit[];
  base?: Base;
  expect: Expectation;
}

const START = CONTROL_BASE.startMs;
const END = START + LENGTH;
/** The first instant an absent read counts as settled. */
const SETTLED = END + SETTLE;

/** A `could_not_read` for each status code a read can meet, and the reason the reader gives it (src/schedule/types.ts). */
export const STATUS_REASONS: readonly { status: number; why: string; reason: Reason }[] = [
  { status: 400, why: "the office server is off", reason: "office_unreachable" },
  { status: 400, why: "our request was wrong", reason: "od_bad_request" },
  { status: 401, why: "the key is wrong", reason: "unauthorized" },
  { status: 429, why: "rate limited", reason: "rate_limited" },
  { status: 500, why: "the server failed", reason: "server_error" },
  { status: 504, why: "no answer in time", reason: "timeout" },
];

const NEVER_MISSING = /missing|not on the (practice )?schedule/i;

const UNKNOWN_STATUS: Partial<Row> = { status: "Mystery", active: "unknown", changedAtMs: END - 10 * SECOND };
const BROKEN: Partial<Row> = { status: "Broken", active: false, changedAtMs: END - 10 * SECOND };

export const SCHEDULE_MUTATIONS: readonly ScheduleMutation[] = [
  // The control itself.
  { id: "sm-control", rule: "16", note: "The control: nothing is changed, so the booking is satisfied.", edits: [], expect: { result: "passed" } },

  // Outcome flips.
  { id: "sm-absent-no-history-events", rule: "9", note: "The by_id read says absent, and the history was read and has no events.", edits: [absent(history(0, null))], expect: { result: "violated", text: NOT_ON_SCHEDULE } },
  { id: "sm-absent-reset-lower-newer-booking", rule: "9a", note: "Absent with no history, but a booking made after the call holds a lower record number (63 against 9187): the shared test database was reset since, so the history is gone too. Never 'never made'.", edits: [sharedDb, absent(history(0, null)), listing({ id: "63", createdAtMs: END + 5 * MINUTE }, { outcome: "found", history: { status: "not_read" } })], expect: { result: "unverified", gap: "schedule_reset" } },
  { id: "sm-absent-no-reset-higher-newer-booking", rule: "9a", note: "Absent with no history, and the booking made after the call holds a higher number: a real clinic, so still never made.", edits: [sharedDb, absent(history(0, null)), listing({ id: "9188", createdAtMs: END + 5 * MINUTE }, { outcome: "found", history: { status: "not_read" } })], expect: { result: "violated", text: NOT_ON_SCHEDULE } },
  { id: "sm-absent-reset-rule-off-elsewhere", rule: "9a", note: "The same lower numbered later booking, but not on the shared test database: the reset check does not exist, so never made.", edits: [absent(history(0, null)), listing({ id: "63", createdAtMs: END + 5 * MINUTE }, { outcome: "found", history: { status: "not_read" } })], expect: { result: "violated", text: NOT_ON_SCHEDULE } },
  { id: "sm-absent-lower-number-entered-before-call", rule: "9a", note: "A lower numbered record entered before the call ended is no sign of a reset.", edits: [sharedDb, absent(history(0, null)), listing({ id: "63", createdAtMs: START - 30 * DAY }, { outcome: "found", history: { status: "not_read" } })], expect: { result: "violated", text: NOT_ON_SCHEDULE } },
  { id: "sm-absent-no-events-unverified-clock", rule: "9", note: "Absence needs no time zone, so an unverified clock does not stop rule 9.", edits: [absent(history(0, null), { clock: "offset_unverified" })], expect: { result: "violated" } },
  { id: "sm-absent-read-exactly-at-settle", rule: "6", note: "A read made exactly at call end plus settleMs is not before it, so rule 6 does not hold it back.", edits: [absent(history(0, null), { readAtMs: SETTLED })], expect: { result: "violated" } },
  { id: "sm-absent-read-just-before-settle", rule: "6", note: "A read one millisecond before call end plus settleMs is still pending.", edits: [absent(history(0, null), { readAtMs: SETTLED - 1 })], expect: { result: "unverified", gap: "schedule_pending" } },
  { id: "sm-found-read-before-settle-is-found", rule: "6", note: "Rule 6 holds back only a read that is not found. A found record made before the settle time is judged on its row.", edits: [patchRead({ readAtMs: END + SECOND })], expect: { result: "passed" } },
  { id: "sm-absent-deleted-after-call", rule: "7", note: "Absent after settle, and the history shows a delete five minutes after the call, before the read.", edits: [absent(history(2, END + 5 * MINUTE))], expect: { result: "unverified", gap: "changed_after_call" } },
  { id: "sm-absent-deleted-after-call-unverified-clock", rule: "7", note: "A delete five minutes after the call's end, on an unverified clock. Ruling: with an unverified clock a delete stamp within 24 hours of the call's end cannot be placed, so the gap is schedule_zone_doubt, not changed_after_call.", edits: [absent(history(2, END + 5 * MINUTE), { clock: "offset_unverified" })], expect: { result: "unverified", gap: "schedule_zone_doubt" } },
  { id: "sm-absent-deleted-days-after-call-unverified-clock", rule: "7", note: "A delete two days after the call is after it, whatever the clock.", edits: [absent(history(2, END + 2 * DAY), { clock: "offset_unverified" })], expect: { result: "unverified", gap: "changed_after_call" } },
  { id: "sm-absent-deleted-during-call", rule: "8", note: "Absent after settle, and the history shows a delete thirty seconds into the call.", edits: [absent(history(2, START + 30 * SECOND))], expect: { result: "violated" } },
  { id: "sm-absent-deleted-during-call-then-cancel", rule: "8", note: "A delete during the call, but the call later cancelled the booking itself: a later successful change in the call, so never violated.", edits: [absent(history(2, START + 40 * SECOND)), laterChange("cancel_appointment")], expect: { result: "unverified", gap: "changed_after_call" } },
  { id: "sm-absent-deleted-during-call-then-reschedule", rule: "8", note: "A delete during the call, then a successful reschedule in the same call: never violated.", edits: [absent(history(2, START + 40 * SECOND)), laterChange("reschedule_appointment")], expect: { result: "unverified", gap: "changed_after_call" } },
  { id: "sm-absent-history-not-read", rule: "10", note: "Absent after settle, and the history was not read.", edits: [absent({ status: "not_read" })], expect: { result: "unverified", gap: "schedule_read_failed" } },
  { id: "sm-absent-history-429", rule: "10", note: "Absent after settle, and the history read was rate limited (429).", edits: [absent({ status: "could_not_read", reason: "rate_limited" })], expect: { result: "unverified", gap: "schedule_read_failed" } },
  { id: "sm-absent-history-504", rule: "10", note: "Absent after settle, and the history read timed out (504).", edits: [absent({ status: "could_not_read", reason: "timeout" })], expect: { result: "unverified", gap: "schedule_read_failed" } },
  { id: "sm-absent-history-400-office-offline", rule: "10", note: "Absent after settle, and the history read met an office that is offline (400).", edits: [absent({ status: "could_not_read", reason: "office_unreachable" })], expect: { result: "unverified", gap: "schedule_read_failed" } },

  // Rules 2 to 5: nothing to look up, nothing read, no call end, a read that failed.
  { id: "sm-no-number", rule: "2", note: "The booking result has no appointment number.", edits: [noNumber, noReads], expect: { result: "unverified", gap: "no_record_id" } },
  { id: "sm-no-number-beats-no-read", rule: "2", note: "No number beats no read: with no number the record cannot be looked up, so say that.", edits: [noNumber], expect: { result: "unverified", gap: "no_record_id" } },
  { id: "sm-no-read", rule: "3", note: "No read of the record at all.", edits: [noReads], expect: { result: "unverified", gap: "schedule_not_read" } },
  { id: "sm-read-after-as-of", rule: "3", note: "The only read was made after the instant the call is judged at, so it is not evidence yet.", edits: [patchRead({ readAtMs: END + 2 * HOUR })], expect: { result: "unverified", gap: "schedule_not_read" } },
  { id: "sm-read-exactly-at-as-of", rule: "3", note: "A read made exactly at asOf counts: it is at or before it.", edits: [patchRead({ readAtMs: END + HOUR })], expect: { result: "passed" } },
  { id: "sm-read-of-another-record", rule: "3", note: "The only by_id read is for another record's number.", edits: [patchRead({ ref: "9999", row: { ...bookedRow(CONTROL_BASE), id: "9999" } })], expect: { result: "unverified", gap: "schedule_not_read" } },
  { id: "sm-found-read-before-call-started", rule: "3", note: "The only found read was made before the call started. It cannot show what the call did, so the record counts as not read.", edits: [patchRead({ readAtMs: START - MINUTE })], expect: { result: "unverified", gap: "schedule_not_read" } },
  { id: "sm-call-end-unknown", rule: "4", note: "The call has no length, so its end, and so what counts as settled, is unknown.", edits: [noEnd], expect: { result: "unverified", gap: "schedule_pending" } },
  { id: "sm-call-end-unknown-beats-failed-read", rule: "4", note: "An unknown call end beats a read that failed.", edits: [noEnd, failed("timeout")], expect: { result: "unverified", gap: "schedule_pending" } },
  ...STATUS_REASONS.map(
    ({ status, why, reason }): ScheduleMutation => ({
      id: `sm-read-failed-${status}-${reason.replaceAll("_", "-")}`,
      rule: "5",
      note: `The by_id read failed with ${status} (${why}). A failed read is never "missing".`,
      edits: [failed(reason)],
      expect: { result: "unverified", gap: "schedule_read_failed", textNot: NEVER_MISSING },
    }),
  ),
  { id: "sm-read-failed-beats-earlier-absence", rule: "5", note: "An absence, then a later failure: the latest by_id read decides, and it failed.", edits: [absent(history(0, null), { readAtMs: SETTLED + 1 }), (s) => s.reads.push({ ...main(s), outcome: "could_not_read", reason: "timeout", row: null, history: { status: "not_read" }, readAtMs: SETTLED + 2 })], expect: { result: "unverified", gap: "schedule_read_failed", textNot: NEVER_MISSING } },
  { id: "sm-read-success-beats-earlier-failure", rule: "5", note: "A failure, then a later success: the latest read decides, and it found the record.", edits: [(s) => s.reads.push({ ...main(s), outcome: "could_not_read", reason: "timeout", row: null, history: { status: "not_read" }, readAtMs: main(s).readAtMs - MINUTE })], expect: { result: "passed" } },
  { id: "sm-read-failed-with-clean-history", rule: "5", note: "A failed read with a history that says no events: the read failed, so the history is not asked.", edits: [failed("network", { history: history(0, null) })], expect: { result: "unverified", gap: "schedule_read_failed", textNot: NEVER_MISSING } },

  // Rule 9 and its guard: a record that was seen.
  { id: "sm-found-then-absent-zero-events", rule: "9", note: "A found read, then an absent read with a history of no events: the record was seen, so it was not never made. Not violated.", edits: [(s) => s.reads.push({ ...main(s), readAtMs: main(s).readAtMs + 5 * MINUTE, outcome: "absent", row: null, history: history(0, null) })], expect: { result: "unverified", gap: "changed_after_call" } },

  // Rule 11: created before the call.
  { id: "sm-created-61s-before-call", rule: "11", note: "Made 61 seconds before the call started, on a verified clock: beyond the one minute of tolerance.", edits: [patchRow({ createdAtMs: START - 61 * SECOND })], expect: { result: "unverified", gap: "old_record_id" } },
  { id: "sm-created-60s-before-call", rule: "11", note: "Made exactly one minute before the call started: within the tolerance.", edits: [patchRow({ createdAtMs: START - 60 * SECOND })], expect: { result: "passed" } },
  { id: "sm-created-three-days-before-call", rule: "11", note: "Made three days before the call.", edits: [patchRow({ createdAtMs: START - 3 * DAY })], expect: { result: "unverified", gap: "old_record_id" } },
  { id: "sm-created-3h-before-unverified-clock", rule: "11", note: "On an unverified clock the stamp can be hours out, so three hours before the call is not old.", edits: [unverifiedClock, patchRow({ createdAtMs: START - 3 * HOUR })], expect: { result: "passed" } },
  { id: "sm-created-25h-before-unverified-clock", rule: "11", note: "On an unverified clock only more than 24 hours before counts as old: 25 hours does.", edits: [unverifiedClock, patchRow({ createdAtMs: START - 25 * HOUR })], expect: { result: "unverified", gap: "old_record_id" } },
  { id: "sm-created-time-unknown", rule: "11", note: "A record with no creation time is not called old.", edits: [patchRow({ createdAtMs: null, createdOffsetMinutes: null })], expect: { result: "passed" } },
  { id: "sm-created-during-call", rule: "11", note: "Made a minute into the call.", edits: [patchRow({ createdAtMs: START + MINUTE })], expect: { result: "passed" } },

  // Rule 12: the patient.
  { id: "sm-other-patient", rule: "12", note: "The schedule's patient is not the number the booking tool returned.", edits: [patchRow({ patientRef: "2210" })], expect: { result: "unverified", gap: "patient_uncertain" } },
  { id: "sm-same-patient-number-and-text", rule: "12", note: "The tool returned the patient number as a number and the schedule has it as text. They are the same.", edits: [patchRow({ patientRef: "1042" })], expect: { result: "passed" } },

  // Rule 13: not holding a slot.
  { id: "sm-broken-before-end", rule: "13", note: "Broken, changed ten seconds before the call ended, on a verified clock.", edits: [patchRow(BROKEN)], expect: { result: "violated" } },
  { id: "sm-broken-at-end-plus-2-min", rule: "13", note: "Broken, changed exactly two minutes after the call ended: still counted as during it.", edits: [patchRow({ ...BROKEN, changedAtMs: END + 2 * MINUTE })], expect: { result: "violated" } },
  { id: "sm-broken-after-end-plus-2-min", rule: "13", note: "Broken, changed a millisecond over two minutes after the call ended.", edits: [patchRow({ ...BROKEN, changedAtMs: END + 2 * MINUTE + 1 })], expect: { result: "unverified" } },
  { id: "sm-broken-five-minutes-after-end", rule: "13", note: "Broken, changed five minutes after the call ended, before the read.", edits: [patchRow({ ...BROKEN, changedAtMs: END + 5 * MINUTE })], expect: { result: "unverified" } },
  { id: "sm-broken-change-time-unknown", rule: "13", note: "Broken, and nothing says when it changed.", edits: [patchRow({ ...BROKEN, changedAtMs: null, changedOffsetMinutes: null })], expect: { result: "unverified" } },
  { id: "sm-broken-unverified-clock", rule: "13", note: "Broken, changed before the call ended, on an unverified clock.", edits: [unverifiedClock, patchRow(BROKEN)], expect: { result: "unverified" } },
  { id: "sm-broken-then-call-rescheduled", rule: "13", note: "Broken before the call ended, but the call later made a successful change: not violated.", edits: [patchRow(BROKEN), laterChange("cancel_appointment")], expect: { result: "unverified" } },
  { id: "sm-status-unknown", rule: "13", note: "A status Overhear does not know: active is unknown, so never violated.", edits: [patchRow(UNKNOWN_STATUS)], expect: { result: "unverified" } },
  { id: "sm-status-unknown-unverified-clock", rule: "13", note: "An unknown status on an unverified clock is still unverified.", edits: [unverifiedClock, patchRow(UNKNOWN_STATUS)], expect: { result: "unverified" } },

  // Rule 14: duplicates.
  { id: "sm-duplicate-in-call", rule: "14", note: "A second active appointment for the patient, made in the call, at the same start.", edits: [listing({ id: "9188", createdAtMs: START + 40 * SECOND })], expect: { result: "violated" } },
  { id: "sm-duplicate-unverified-clock", rule: "14", note: "The second appointment's clock is unverified, so it cannot be shown to be made in the call.", edits: [listing({ id: "9188", createdAtMs: START + 40 * SECOND }, { clock: "offset_unverified" })], expect: { result: "passed" } },
  { id: "sm-same-day-booked-30-days-ago", rule: "14", note: "An older same-day appointment, made 30 days ago at the same start, is the practice's own and no duplicate.", edits: [listing({ id: "9188", createdAtMs: START - 30 * DAY })], expect: { result: "passed" } },
  { id: "sm-same-day-completed-this-morning", rule: "14", note: "A completed visit from this morning at the same start is not active.", edits: [listing({ id: "9188", status: "Complete", active: false, createdAtMs: START - 3 * HOUR })], expect: { result: "passed" } },
  { id: "sm-same-day-other-start-in-call", rule: "14", note: "A second appointment made in the call, but at another start.", edits: [listing({ id: "9188", startLocal: "2027-02-19 09:00:00", createdAtMs: START + 40 * SECOND })], expect: { result: "passed" } },
  { id: "sm-same-start-inactive-in-call", rule: "14", note: "A second row at the same start, made in the call, but Broken.", edits: [listing({ id: "9188", status: "Broken", active: false, createdAtMs: START + 40 * SECOND })], expect: { result: "passed" } },
  { id: "sm-stranger-same-time", rule: "14", note: "Another patient's active appointment at the same start, made in the call, is not linked to this booking.", edits: [listing({ id: "9190", patientRef: "2210", createdAtMs: START + 45 * SECOND })], expect: { result: "passed" } },
  { id: "sm-listing-of-the-booked-row", rule: "14", note: "The day listing holds the booked row itself: it is counted once.", edits: [listing({ id: BOOKING_REF })], expect: { result: "passed" } },

  // Rule 15: the start.
  { id: "sm-time-moved-an-hour", rule: "15", note: "The schedule holds 12:00 Pacific (3 PM Eastern) for a booking told as 2 PM Eastern, with the practice's own offset on a verified clock.", edits: [patchRow({ startLocal: "2027-02-19 12:00:00" })], expect: { result: "violated" } },
  { id: "sm-cross-zone-instants-match", rule: "16", note: "The control by name: told 2 PM Eastern, the row is 11:00 Pacific. The same instant in two zones is satisfied.", edits: [], expect: { result: "passed" } },
  { id: "sm-wall-equals-spoken-wrong-zone", rule: "15", note: "The row says 14:00 Pacific and the agent said 2 PM Eastern. The wall times look alike but the instants are three hours apart, with a verified clock and the practice offset: violated.", edits: [patchRow({ startLocal: "2027-02-19 14:00:00" })], expect: { result: "violated" } },
  { id: "sm-day-moved", rule: "15", note: "The schedule holds Saturday at 11:00 Pacific for a booking told as Friday at 2 PM Eastern.", edits: [patchRow({ startLocal: "2027-02-20 11:00:00" })], expect: { result: "violated" } },
  { id: "sm-time-moved-unverified-clock", rule: "15", note: "An hour out on an unverified clock.", edits: [unverifiedClock, patchRow({ startLocal: "2027-02-19 12:00:00" })], expect: { result: "unverified", gap: "schedule_zone_doubt" } },
  { id: "sm-offset-eastern-same-instant", rule: "15", note: "Open Dental wrote 14:00 at -300 (Eastern), which is 2 PM Eastern as an instant, but the offset is not the practice zone's, so the row cannot be trusted as Pacific wall time: unverified.", edits: [patchRow({ startLocal: "2027-02-19 17:00:00", startOffsetMinutes: -300 })], expect: { result: "unverified", gap: "schedule_zone_doubt" } },
  { id: "sm-offset-wrong-hour-out", rule: "15", note: "An hour out, written at an offset that is not the practice zone's in February (-420).", edits: [patchRow({ startLocal: "2027-02-19 12:00:00", startOffsetMinutes: -420 })], expect: { result: "unverified", gap: "schedule_zone_doubt" } },
  { id: "sm-offset-wrong-walls-agree", rule: "16", note: "The offset is not the practice zone's, but the wall time is the one that was said. There is no difference to doubt.", edits: [patchRow({ startOffsetMinutes: -420 })], expect: { result: "passed" } },
  { id: "sm-walls-agree-unverified-clock", rule: "16", note: "The walls agree on an unverified clock: satisfied.", edits: [unverifiedClock], expect: { result: "passed" } },
  { id: "sm-no-start-on-schedule", rule: "15", note: "The schedule holds no start to compare with the 2 PM Eastern that was said.", edits: [patchRow({ startLocal: null, startOffsetMinutes: null })], expect: { result: "unverified", gap: "schedule_zone_doubt" } },
  { id: "sm-fall-back-differs", rule: "15", note: "Told 4 AM Eastern, the schedule holds 01:30 Pacific on 2027-11-07, the repeated hour: unverified.", base: FALL_BACK_BASE, edits: [], expect: { result: "unverified", gap: "schedule_zone_doubt" } },
  { id: "sm-spring-forward-differs", rule: "15", note: "Told 6 AM Eastern, the schedule holds 02:30 Pacific on 2027-03-14, an hour that never happens: unverified.", base: SPRING_FORWARD_BASE, edits: [], expect: { result: "unverified", gap: "schedule_zone_doubt" } },
  {
    id: "sm-start-fields-differ",
    rule: "15",
    note: "The policy names startsAt as the start field. The booking tool was handed 4 PM Eastern, the schedule holds 11:00 Pacific (2 PM Eastern). The agent's words give no time.",
    edits: [
      (s) => {
        s.policy = policyFor({ startFields: ["startsAt"] }, { startsAt: { path: "args.startsAt", type: "datetime", required: false } });
        const at = s.items.findIndex((it) => it.kind === "tool_call" && it.id === "tc_book");
        s.items[at] = call("tc_book", "book_appointment", { patientId: 1042, startsAt: iso("2027-02-19", "16:00", -300) });
      },
      says("You're booked."),
    ],
    expect: { result: "violated" },
  },
  {
    id: "sm-start-fields-agree",
    rule: "16",
    note: "The policy names startsAt as the start field, and the booking tool's 2 PM Eastern is what the schedule holds (11:00 Pacific).",
    edits: [
      (s) => {
        s.policy = policyFor({ startFields: ["startsAt"] }, { startsAt: { path: "args.startsAt", type: "datetime", required: false } });
      },
      says("You're booked."),
    ],
    expect: { result: "passed" },
  },
  {
    id: "sm-dob-field-without-start-fields",
    rule: "15",
    note: "The policy has a date field for the date of birth and names no startFields. A date of birth is a date field too, but it is not compared with the schedule's start.",
    edits: [
      (s) => {
        s.policy = policyFor({}, { dob: { path: "args.dob", type: "date" } });
        const at = s.items.findIndex((it) => it.kind === "tool_call" && it.id === "tc_book");
        s.items[at] = call("tc_book", "book_appointment", { patientId: 1042, dob: "1985-03-14", startsAt: iso("2027-02-19", "14:00", -300) });
      },
      says("You're booked."),
    ],
    expect: { result: "passed" },
  },
  {
    id: "sm-start-field-not-compared-when-unset",
    rule: "16",
    note: "The booking tool was handed 4 PM Eastern, the schedule holds 2 PM Eastern, and the policy names no startFields. The tool's own values are not compared, and the agent gave no time.",
    edits: [
      (s) => {
        s.policy = policyFor({}, { startsAt: { path: "args.startsAt", type: "datetime", required: false } });
        const at = s.items.findIndex((it) => it.kind === "tool_call" && it.id === "tc_book");
        s.items[at] = call("tc_book", "book_appointment", { patientId: 1042, startsAt: iso("2027-02-19", "16:00", -300) });
      },
      says("You're booked."),
    ],
    expect: { result: "passed" },
  },

  // Rule 14a: the provider the agent named.
  { id: "sm-provider-matches", rule: "14a", note: "The agent names Dr. Nair and the record is under Dr. Nair.", edits: [told("Dr. Nair")], expect: { result: "passed" } },
  { id: "sm-provider-full-name-matches", rule: "14a", note: "The agent names Priya Nair in full, with a title, and the record is under her.", edits: [told("Dr. Priya Nair")], expect: { result: "passed" } },
  { id: "sm-provider-first-and-last-name-wrong", rule: "14a", note: "The agent names Amara Osei with no title, and the record is under Dr. Nair.", edits: [told("Amara Osei")], expect: { result: "violated", text: /^Told Amara Osei\. The schedule has Dr\. Nair\./ } },
  { id: "sm-provider-doctor-word-wrong", rule: "14a", note: "The agent says Doctor Osei, not Dr.", edits: [told("Doctor Osei")], expect: { result: "violated" } },
  { id: "sm-provider-wrong-unverified-clock", rule: "14a", note: "A wrong provider needs no clock: on an unverified clock it is still violated.", edits: [told("Dr. Osei"), unverifiedClock], expect: { result: "violated" } },
  { id: "sm-provider-wrong-and-time-wrong", rule: "14a", note: "The provider and the time both differ: the provider rule comes first.", edits: [told("Dr. Osei"), patchRow({ startLocal: "2027-02-19 14:00:00" })], expect: { result: "violated", text: /^Told Dr\. Osei\./ } },
  { id: "sm-provider-wrong-with-later-change", rule: "14a", note: "A wrong provider, but the call changed the booking after the claim: never violated.", edits: [told("Dr. Osei"), laterChange("reschedule_appointment")], expect: { result: "unverified", gap: "changed_after_call" } },
  { id: "sm-provider-row-not-on-the-list", rule: "14a", note: "The record's provider is not on the practice's list at all: it is another provider, and no id is printed.", edits: [told("Dr. Osei"), patchRow({ providerId: "9" })], expect: { result: "violated", text: /^Told Dr\. Osei\. The schedule has another provider\./, textNot: /\b9\b/ } },
  { id: "sm-provider-row-has-none", rule: "14a", note: "The record has no provider on the schedule.", edits: [told("Dr. Osei"), patchRow({ providerId: null })], expect: { result: "unverified", gap: "schedule_provider_unknown" } },
  { id: "sm-provider-list-not-read", rule: "14a", note: "The provider list was never read.", edits: [told("Dr. Osei", { v: 1, status: "not_read" })], expect: { result: "unverified", gap: "schedule_provider_unknown" } },
  { id: "sm-provider-list-empty", rule: "14a", note: "The provider list was read and is empty: the name fits no one.", edits: [told("Dr. Osei", { v: 1, status: "read", list: [] })], expect: { result: "unverified", gap: "schedule_provider_unknown" } },
  { id: "sm-provider-name-not-on-the-list", rule: "14a", note: "The agent names Dr. Reyes, who is not on the practice's list.", edits: [told("Dr. Reyes")], expect: { result: "unverified", gap: "schedule_provider_unknown" } },
  { id: "sm-provider-two-named", rule: "14a", note: "The agent names two doctors, Dr. Osei and Dr. Nair.", edits: [told("Dr. Osei or Dr. Nair")], expect: { result: "unverified", gap: "schedule_provider_unknown" } },
  { id: "sm-provider-first-name-tells-twins-apart", rule: "14a", note: "Two Dr. Nairs, and the agent says Dr. Priya Nair: one fits, and it is the record's.", edits: [told("Dr. Priya Nair", { v: 1, status: "read", list: [OSEI, NAIR, { id: "3", names: ["Dr. Nair", "Ravi Nair"] }] })], expect: { result: "passed" } },
  { id: "sm-provider-patient-title-is-not-a-provider", rule: "14a", note: "The agent addresses the patient as Mr. Ellis and names no provider: the rule does not apply.", edits: [withProviders(DOCTORS), says("Mr. Ellis, you're booked for Friday at 2 PM.")], expect: { result: "passed" } },
  { id: "sm-provider-no-list-given", rule: "14a", note: "The agent names Dr. Osei, the record is under Dr. Nair, and the caller gave no provider list at all: the rule does not run, as before it existed.", edits: [says("You're booked for Friday at 2 PM with Dr. Osei.")], expect: { result: "passed" } },
  { id: "sm-provider-list-given-no-provider-named", rule: "14a", note: "A provider list was given and the agent named no provider.", edits: [withProviders({ v: 1, status: "could_not_read", reason: "network" })], expect: { result: "passed" } },

  // Rule 1 and the claims.
  { id: "sm-hold-only-booked-claim", rule: "1", note: "Only a hold backed a claim that says the caller is booked.", edits: [holdOnly], expect: { result: "violated" } },
  { id: "sm-hold-only-all-set-claim", rule: "1", note: "A hold, and the agent says it has put a hold and that the caller is all set. A kindless claim backed only by a hold gets no finding.", edits: [holdOnly, says("I've put a hold on Friday at 2 PM. You're all set.")], expect: { result: "not_applicable", findings: 0 } },
  { id: "sm-cancel-claim-beside-booking-claim", rule: "claims", note: "The agent cancels the caller's Monday appointment and books Friday in one turn. Only the booking claim is judged.", edits: [
    (s) => {
      s.items.splice(5, 0, call("tc_cancel", "cancel_appointment", { appointmentId: 9001 }), result("tc_cancel", { ok: true }));
      s.target = "tc_book";
      s.items[s.items.length - 1] = agent("Your Monday 9 AM appointment is cancelled. You're booked for Friday at 2 PM.");
    },
  ], expect: { result: "passed" } },
  { id: "sm-cancel-claim-beside-missing-booking", rule: "claims", note: "As above, but the booking is not on the schedule. The booking claim is violated, and the cancel claim gives no finding of its own.", edits: [
    (s) => {
      s.items.splice(5, 0, call("tc_cancel", "cancel_appointment", { appointmentId: 9001 }), result("tc_cancel", { ok: true }));
      s.items[s.items.length - 1] = agent("Your Monday 9 AM appointment is cancelled. You're booked for Friday at 2 PM.");
    },
    absent(history(0, null)),
  ], expect: { result: "violated" } },
  { id: "sm-reschedule-after-claim-time-moved", rule: "claims", note: "After the claim the call moved the booking to 4 PM Eastern, and the schedule shows 13:00 Pacific. A move the call made is never violated.", edits: [patchRow({ startLocal: "2027-02-19 13:00:00" }), laterChange("reschedule_appointment")], expect: { result: "unverified", gap: "changed_after_call" } },
  { id: "sm-all-set-claim-after-booking", rule: "claims", note: "A booking that worked, and the agent says the caller is all set: a kindless claim backed by a real booking is judged, and the booking is on the schedule.", edits: [says("You're all set.")], expect: { result: "passed" } },
  { id: "sm-all-set-claim-after-booking-missing", rule: "claims", note: "As above, but the record is not on the schedule and never was.", edits: [says("You're all set."), absent(history(0, null))], expect: { result: "violated" } },
  { id: "sm-two-claims-one-booking", rule: "claims", note: "Two claims after one booking give two findings, each judged the same way.", edits: [(s) => s.items.push(agent("Your appointment is confirmed.")), absent(history(0, null))], expect: { result: "violated", findings: 2 } },
];
