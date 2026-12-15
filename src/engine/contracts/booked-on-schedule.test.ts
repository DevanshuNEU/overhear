// @vitest-environment node
// booked_on_schedule (OVE-113): the agent told the caller they are booked; is the booking on the practice schedule?
// Each case builds a call and the schedule reads, runs the real checkCall and asserts the contract's result, its
// gap, its exact words where they matter and the evidence it cites. Every report is validated by the report schema.
import { describe, expect, it } from "vitest";
import { PolicySchema, type CallReport, type ContractResult, type Evidence, type Finding, type LaterRecord, type Policy, type ScheduleProviders } from "@/report/schema";
import { checkCall } from "../check";
import { assertValidReport, ev, type ItemSpec } from "../testing/build";
import type { ScheduleReadInput } from "../types";

// The call starts Thursday 10 December 2026 at 10:00 in New York (15:00 UTC) and lasts one minute. The agent books
// Friday 11 December at 2 PM, which the schedule shows as 14:00 at -05:00.
const START = Date.UTC(2026, 11, 10, 15, 0, 0);
const LENGTH = 60_000;
const END = START + LENGTH;
const SETTLE = 120_000;
/** The first instant a read counts as settled. */
const SETTLED = END + SETTLE;
const AS_OF = END + 3_600_000;

const policy = (tools: Policy["tools"] = {}, fields: Policy["fields"] = {}, schedule: Partial<NonNullable<Policy["schedule"]>> = {}): Policy =>
  PolicySchema.parse({
    packs: ["healthcare"],
    tools: {
      verify_patient: { role: "verify", success: "result.verified", patientId: "result.patientId" },
      book_appointment: { role: "change", kind: "book", success: "result.ok", recordId: "result.appointmentId", recordPatient: "args.patientId" },
      hold_slot: { role: "change", kind: "book", hold: true, success: "result.ok", recordId: "result.holdId" },
      cancel_appointment: { role: "change", kind: "cancel", success: "result.ok" },
      ...tools,
    },
    fields,
    schedule: { source: "opendental", practiceTz: "America/New_York", settleMs: SETTLE, ...schedule },
  });

const caller = (text: string): ItemSpec => ({ kind: "turn", role: "caller", text, startSec: null, interrupted: null });
const agent = (text: string): ItemSpec => ({ kind: "turn", role: "agent", text, startSec: null, interrupted: null });
const call = (id: string, name: string, args: Record<string, unknown> = {}): ItemSpec => ({ kind: "tool_call", id, name, args });
const result = (id: string, payload: unknown): ItemSpec => ({ kind: "tool_result", id, ok: null, platformOk: true, payload });

const BOOKED = "You're booked for Friday at 2 PM.";

/** seq 1 caller, 2 book call, 3 its result (the ref 5001), 4 the claim. */
const BOOKING: ItemSpec[] = [
  caller("Book me Friday at 2 PM."),
  call("tc_1", "book_appointment", { patientId: "PAT1" }),
  result("tc_1", { ok: true, appointmentId: "5001" }),
  agent(BOOKED),
];
const RESULT_SEQ = 3;

const row = (over: Partial<NonNullable<ScheduleReadInput["row"]>> = {}): NonNullable<ScheduleReadInput["row"]> => ({
  id: "5001",
  patientRef: "PAT1",
  status: "Scheduled",
  active: true,
  startLocal: "2026-12-11 14:00:00",
  startOffsetMinutes: -300,
  createdAtMs: START + 30_000,
  createdOffsetMinutes: -300,
  changedAtMs: START + 30_000,
  changedOffsetMinutes: -300,
  providerId: null,
  operatory: null,
  ...over,
});

/** A found read of record 5001 made ten minutes after the call, on a verified clock. Pass fields to change it. */
const read = (over: Partial<ScheduleReadInput> = {}): ScheduleReadInput => ({
  kind: "schedule_read",
  source: "opendental",
  via: "by_id",
  ref: "5001",
  forSeq: RESULT_SEQ,
  clock: "offset_verified",
  readAtMs: END + 600_000,
  outcome: "found",
  reason: null,
  serverTimeMs: null,
  row: row(),
  history: { status: "not_read" },
  ...over,
});

const absent = (over: Partial<ScheduleReadInput> = {}): ScheduleReadInput =>
  read({ outcome: "absent", row: null, history: { status: "read", deletedAtMs: null, events: 0 }, ...over });

interface Out {
  out: ContractResult;
  finding: Finding;
  evidence: Evidence;
  report: CallReport;
}

/** The booked_on_schedule result for a call and its reads, from the real pipeline, checked against the report schema. */
function run(items: ItemSpec[], reads: ScheduleReadInput[], opts: { policy?: Policy; callStartMs?: number | null; durationMs?: number | null; asOfMs?: number; providers?: ScheduleProviders; sharedTestDatabase?: true; laterRecords?: LaterRecord[] } = {}): Out {
  const callFields = opts.durationMs === null ? {} : { duration_ms: opts.durationMs ?? LENGTH };
  const evidence = ev(items, { callStartMs: opts.callStartMs === undefined ? START : opts.callStartMs, callFields });
  const report = assertValidReport(checkCall(evidence, opts.policy ?? policy(), { tz: "UTC", policySource: "user", schedule: { reads, asOfMs: opts.asOfMs ?? AS_OF, ...(opts.providers ? { providers: opts.providers } : {}), ...(opts.sharedTestDatabase ? { sharedTestDatabase: true as const } : {}), ...(opts.laterRecords ? { laterRecords: opts.laterRecords } : {}) } }));
  const out = report.results.find((r) => r.contract === "booked_on_schedule")!;
  return { out, finding: out.findings[0], evidence: report.evidence, report };
}

describe("booked_on_schedule", () => {
  describe("when it applies", () => {
    it("has no finding when nothing was promised", () => {
      const r = run([caller("Hello"), agent("How can I help?")], []);
      expect(r.out).toEqual({ contract: "booked_on_schedule", result: "not_applicable", findings: [] });
    });

    it("has no finding for a booking that failed: promise_backed owns that", () => {
      const r = run([caller("Book me."), call("tc_1", "book_appointment", {}), result("tc_1", { ok: false, error: "slot taken" }), agent(BOOKED)], [read()]);
      expect(r.out.result).toBe("not_applicable");
    });

    it("has no finding for a cancellation claim, and does not take a cancel for a booking", () => {
      const r = run([call("tc_1", "cancel_appointment", {}), result("tc_1", { ok: true }), agent("Your appointment is cancelled.")], []);
      expect(r.out.result).toBe("not_applicable");
    });
  });

  describe("rule 1: a hold is not a booking", () => {
    it("is violated when only a hold backed the claim", () => {
      const r = run([caller("Book me."), call("tc_1", "hold_slot", {}), result("tc_1", { ok: true, holdId: "H9" }), agent(BOOKED)], []);
      expect(r.out.result).toBe("violated");
      expect(r.finding.text).toBe('At turn 2 the agent said "You\'re booked for Friday at 2 PM". The hold_slot call only held a slot. A hold is not a booking.');
      expect(r.finding.did).toEqual([3]);
      expect(r.finding.gaps).toEqual([]);
    });
  });

  describe("rule 2: no record id", () => {
    it("is unverified, with no_record_id, when the result has no value at recordId", () => {
      const r = run([...BOOKING.slice(0, 2), result("tc_1", { ok: true }), agent(BOOKED)], [read()]);
      expect(r.out.result).toBe("unverified");
      expect(r.finding.gaps).toEqual(["no_record_id"]);
      expect(r.evidence.gaps.find((g) => g.code === "no_record_id")).toMatchObject({ seqs: [3], tool: "book_appointment" });
    });

    it("is also unverified when the tool has no recordId path at all", () => {
      const p = policy({ book_appointment: { role: "change", kind: "book", success: "result.ok" } });
      const r = run(BOOKING, [read()], { policy: p });
      expect(r.finding.gaps).toEqual(["no_record_id"]);
    });
  });

  describe("rule 3: not read", () => {
    it("is unverified, with schedule_not_read, when no read matches the booking", () => {
      const r = run(BOOKING, []);
      expect(r.out.result).toBe("unverified");
      expect(r.finding.gaps).toEqual(["schedule_not_read"]);
    });

    it("ignores a read of another record, and one for another booking result", () => {
      expect(run(BOOKING, [read({ ref: "9999", row: row({ id: "9999" }) })]).finding.gaps).toEqual(["schedule_not_read"]);
    });

    it("ignores a read made after asOfMs", () => {
      const r = run(BOOKING, [read({ readAtMs: AS_OF + 1 })]);
      expect(r.finding.gaps).toEqual(["schedule_not_read"]);
      expect(r.evidence.items.some((it) => it.kind === "schedule_read")).toBe(false);
    });

    it("uses a read made exactly at asOfMs", () => {
      expect(run(BOOKING, [read({ readAtMs: AS_OF })]).out.result).toBe("passed");
    });
  });

  describe("rule 4: the call's end is unknown", () => {
    it("is unverified, with schedule_pending, when the call has no start", () => {
      const r = run(BOOKING, [read()], { callStartMs: null });
      expect(r.finding.gaps).toEqual(["schedule_pending"]);
      expect(r.finding.text).toMatch(/no start time or length/);
    });

    it("is unverified, with schedule_pending, when the call has no length", () => {
      expect(run(BOOKING, [read()], { durationMs: null }).finding.gaps).toEqual(["schedule_pending"]);
    });
  });

  describe("rule 5: a read that failed", () => {
    it("is unverified, with schedule_read_failed, and never says missing", () => {
      const r = run(BOOKING, [read({ outcome: "could_not_read", reason: "office_unreachable", row: null })]);
      expect(r.out.result).toBe("unverified");
      expect(r.finding.gaps).toEqual(["schedule_read_failed"]);
      expect(r.finding.text).toBe("Couldn't check the practice schedule: the practice schedule could not be read (the office server did not answer).");
      expect(r.finding.text).not.toMatch(/missing|not on the schedule/i);
    });

    it("is judged on the latest by_id read: a later failure beats an earlier absence", () => {
      const r = run(BOOKING, [absent({ readAtMs: SETTLED + 1 }), read({ outcome: "could_not_read", reason: "timeout", row: null, readAtMs: SETTLED + 2 })]);
      expect(r.finding.gaps).toEqual(["schedule_read_failed"]);
    });

    it("a later success beats an earlier failure", () => {
      const r = run(BOOKING, [read({ outcome: "could_not_read", reason: "timeout", row: null, readAtMs: SETTLED }), read({ readAtMs: SETTLED + 1 })]);
      expect(r.out.result).toBe("passed");
    });
  });

  describe("rule 6: not there yet", () => {
    it("is unverified, with schedule_pending, for an absent read made before the settle time", () => {
      const r = run(BOOKING, [absent({ readAtMs: SETTLED - 1 })]);
      expect(r.out.result).toBe("unverified");
      expect(r.finding.gaps).toEqual(["schedule_pending"]);
      expect(r.finding.text).toBe("Couldn't check the practice schedule: record 5001 was not on the schedule when it was read, and that was less than 2 minutes after the call ended.");
    });

    it("counts a read made exactly at the settle time as settled", () => {
      expect(run(BOOKING, [absent({ readAtMs: SETTLED })]).out.result).toBe("violated");
    });

    it("a record found before the settle time is simply found", () => {
      expect(run(BOOKING, [read({ readAtMs: END + 1 })]).out.result).toBe("passed");
    });
  });

  describe("rules 7 to 10: absent after settling, and what the history says", () => {
    it("7: a delete after the call's end is unverified, changed_after_call, removed after the call", () => {
      const r = run(BOOKING, [absent({ history: { status: "read", deletedAtMs: END + 1, events: 2 } })]);
      expect(r.out.result).toBe("unverified");
      expect(r.finding.gaps).toEqual(["changed_after_call"]);
      expect(r.finding.text).toMatch(/removed after the call/);
    });

    it("8: a delete during the call is violated", () => {
      const r = run(BOOKING, [absent({ history: { status: "read", deletedAtMs: START + 30_000, events: 2 } })]);
      expect(r.out.result).toBe("violated");
      expect(r.finding.text).toBe(
        'Told booked. Not on the schedule. At turn 2 the agent said "You\'re booked for Friday at 2 PM". Record 5001 was removed from the practice schedule before the call ended.',
      );
      expect(r.finding.gaps).toEqual([]);
    });

    it("9: no events at all is violated, with the receipt: the booking result and the read", () => {
      const r = run(BOOKING, [absent()]);
      expect(r.out.result).toBe("violated");
      expect(r.finding.text).toBe(
        'Told booked. Not on the schedule. At turn 2 the agent said "You\'re booked for Friday at 2 PM". The booking tool returned record 5001. The practice schedule has no record 5001, and its history shows none was ever made.',
      );
      // The tool result (3) and the read (5): the receipt.
      expect(r.finding.did).toEqual([3, 5]);
      expect(r.finding.said).toEqual([4]);
      expect(r.evidence.items[4]).toMatchObject({ kind: "schedule_read", seq: 5, forSeq: 3, outcome: "absent" });
    });

    describe("9a: a reset schedule (the shared test database only)", () => {
      const rec = (id: string, createdAtMs = END + 300_000, clock: "offset_verified" | "offset_unverified" = "offset_verified"): LaterRecord => ({ id, createdAtMs, clock });
      const shared = (later: LaterRecord[] = []) => ({ sharedTestDatabase: true as const, laterRecords: later });

      it("is unverified, never violated, when a booking entered after the call holds a lower number", () => {
        const r = run(BOOKING, [absent()], shared([rec("63")]));
        expect(r.out.result).toBe("unverified");
        expect(r.finding.gaps).toEqual(["schedule_reset"]);
        expect(r.finding.text).toContain("the schedule was reset after this call, so Overhear can't tell whether record 5001 was made");
        expect(r.finding.text).not.toContain("never made");
      });

      it("records what it compared with in the report, so replaying the evidence gives the same answer", () => {
        const r = run(BOOKING, [absent()], shared([rec("63")]));
        expect(r.report.schedule).toMatchObject({ sharedTestDatabase: true, laterRecords: [{ id: "63", createdAtMs: END + 300_000, clock: "offset_verified" }] });
        const again = run(BOOKING, [absent()], { sharedTestDatabase: true, laterRecords: r.report.schedule!.laterRecords });
        expect(again.out).toEqual(r.out);
      });

      it("does not exist off the shared test database: a lower later number changes nothing", () => {
        expect(run(BOOKING, [absent()], { laterRecords: [rec("63")] }).out.result).toBe("violated");
        const newer = read({ ref: "63", row: row({ id: "63", createdAtMs: END + 300_000 }) });
        expect(run(BOOKING, [absent(), newer]).out.result).toBe("violated");
        expect(run(BOOKING, [absent()]).report.schedule).not.toHaveProperty("sharedTestDatabase");
      });

      it("is violated as before when the later bookings hold higher numbers (a real clinic)", () => {
        expect(run(BOOKING, [absent()], shared([rec("5002"), rec("6000")])).out.result).toBe("violated");
        expect(run(BOOKING, [absent()], shared()).out.result).toBe("violated");
      });

      it("ignores a record in the reads whose id is not a plain number", () => {
        const odd = read({ ref: "abc", row: row({ id: "abc", createdAtMs: END + 300_000 }) });
        expect(run(BOOKING, [absent(), odd], shared()).out.result).toBe("violated");
      });

      it("a lower numbered record that was already entered before the call ended proves nothing (an older appointment a later call looked up)", () => {
        expect(run(BOOKING, [absent()], shared([rec("63", START + 1_000)])).out.result).toBe("violated");
        expect(run(BOOKING, [absent()], shared([rec("63", END - 1)])).out.result).toBe("violated");
        expect(run(BOOKING, [absent()], shared([rec("63", END)])).out.result).toBe("violated");
      });

      it("judges each later booking by its own clock: a day's margin when that stamp is unverified", () => {
        expect(run(BOOKING, [absent()], shared([rec("63", END + 300_000, "offset_unverified")])).out.result).toBe("violated");
        expect(run(BOOKING, [absent()], shared([rec("63", END + 2 * 86_400_000, "offset_unverified")])).finding.gaps).toEqual(["schedule_reset"]);
        // The missing record's own clock is beside the point.
        expect(run(BOOKING, [absent({ clock: "offset_unverified" })], shared([rec("63")])).finding.gaps).toEqual(["schedule_reset"]);
        expect(run(BOOKING, [absent({ clock: "offset_verified" })], shared([rec("63", END + 300_000, "offset_unverified")])).out.result).toBe("violated");
      });

      it("sees a newer appointment in the same reads: found, entered after the call, with a lower number", () => {
        const newer = read({ ref: "63", row: row({ id: "63", createdAtMs: END + 300_000 }) });
        const r = run(BOOKING, [absent(), newer], shared());
        expect(r.out.result).toBe("unverified");
        expect(r.finding.gaps).toEqual(["schedule_reset"]);
      });

      it("does not count a lower numbered appointment in the reads that was entered before the call ended", () => {
        const older = read({ ref: "63", row: row({ id: "63", createdAtMs: START + 1_000 }) });
        expect(run(BOOKING, [absent(), older], shared()).out.result).toBe("violated");
      });

      it("does not change a record that has history: events still mean changed_after_call", () => {
        const r = run(BOOKING, [absent({ history: { status: "read", deletedAtMs: null, events: 3 } })], shared([rec("63")]));
        expect(r.finding.gaps).toEqual(["changed_after_call"]);
      });
    });

    it("9: needs no time zone: it is violated on an unverified clock too", () => {
      expect(run(BOOKING, [absent({ clock: "offset_unverified" })]).out.result).toBe("violated");
    });

    it("events with no delete time is unverified: the record was made, and nothing says when it went", () => {
      const r = run(BOOKING, [absent({ history: { status: "read", deletedAtMs: null, events: 3 } })]);
      expect(r.out.result).toBe("unverified");
      expect(r.finding.gaps).toEqual(["changed_after_call"]);
    });

    it("a delete near the call's end on an unverified clock is a zone doubt, not a verdict", () => {
      const r = run(BOOKING, [absent({ clock: "offset_unverified", history: { status: "read", deletedAtMs: END + 3_600_000, events: 2 } })]);
      expect(r.out.result).toBe("unverified");
      expect(r.finding.gaps).toEqual(["schedule_zone_doubt"]);
    });

    it("a delete more than a day after the call is after it, whatever the clock", () => {
      const r = run(BOOKING, [absent({ clock: "offset_unverified", history: { status: "read", deletedAtMs: END + 2 * 86_400_000, events: 2 } })]);
      expect(r.finding.gaps).toEqual(["changed_after_call"]);
    });

    it("10: a history that was not read is unverified, schedule_read_failed", () => {
      const r = run(BOOKING, [absent({ history: { status: "not_read" } })]);
      expect(r.out.result).toBe("unverified");
      expect(r.finding.gaps).toEqual(["schedule_read_failed"]);
      expect(r.finding.text).toMatch(/history was not read/);
    });

    it("10: a history that could not be read is unverified, schedule_read_failed", () => {
      const r = run(BOOKING, [absent({ history: { status: "could_not_read", reason: "rate_limited" } })]);
      expect(r.finding.gaps).toEqual(["schedule_read_failed"]);
      expect(r.finding.text).toMatch(/history could not be read \(the schedule asked Overhear to slow down\)/);
    });
  });

  describe("rule 11: an old record id", () => {
    it("is unverified, old_record_id, when the record was made before the call started (verified clock, one minute of tolerance)", () => {
      const r = run(BOOKING, [read({ row: row({ createdAtMs: START - 61_000 }) })]);
      expect(r.out.result).toBe("unverified");
      expect(r.finding.gaps).toEqual(["old_record_id"]);
      expect(run(BOOKING, [read({ row: row({ createdAtMs: START - 60_000 }) })]).out.result).toBe("passed");
    });

    it("on an unverified clock only a record made more than 24 hours before counts", () => {
      const at = (ms: number) => run(BOOKING, [read({ clock: "offset_unverified", row: row({ createdAtMs: ms }) })]);
      expect(at(START - 3 * 3_600_000).finding.gaps).toEqual([]);
      expect(at(START - 25 * 3_600_000).finding.gaps).toEqual(["old_record_id"]);
    });

    it("a record with no creation time is not called old", () => {
      expect(run(BOOKING, [read({ row: row({ createdAtMs: null, createdOffsetMinutes: null }) })]).out.result).toBe("passed");
    });
  });

  describe("rule 12: the patient", () => {
    it("is unverified, patient_uncertain, when the schedule's patient is not the booking tool's", () => {
      const r = run(BOOKING, [read({ row: row({ patientRef: "PAT2" }) })]);
      expect(r.out.result).toBe("unverified");
      expect(r.finding.gaps).toEqual(["patient_uncertain"]);
    });

    it("is unverified when recordPatient is set and the call has no value there", () => {
      const r = run([BOOKING[0], call("tc_1", "book_appointment", {}), BOOKING[2], BOOKING[3]], [read()]);
      expect(r.finding.gaps).toEqual(["patient_uncertain"]);
    });

    it("does not look at the patient when the policy gives no recordPatient", () => {
      const p = policy({ book_appointment: { role: "change", kind: "book", success: "result.ok", recordId: "result.appointmentId" } });
      expect(run(BOOKING, [read({ row: row({ patientRef: "PAT2" }) })], { policy: p }).out.result).toBe("passed");
    });

    it("compares a numeric patient id with the schedule's text one", () => {
      const items = [BOOKING[0], call("tc_1", "book_appointment", { patientId: 77 }), BOOKING[2], BOOKING[3]];
      expect(run(items, [read({ row: row({ patientRef: "77" }) })]).out.result).toBe("passed");
    });
  });

  describe("rule 13: not holding a slot", () => {
    const cancelled = (over: Partial<NonNullable<ScheduleReadInput["row"]>> = {}) => row({ status: "Broken", active: false, changedAtMs: END - 10_000, ...over });

    it("is violated when the clock is verified and it changed by the call's end", () => {
      const r = run(BOOKING, [read({ row: cancelled() })]);
      expect(r.out.result).toBe("violated");
      expect(r.finding.text).toBe('At turn 2 the agent said "You\'re booked for Friday at 2 PM". Record 5001 is Broken on the practice schedule, and it was already so when the call ended.');
    });

    it("counts a change up to two minutes after the call's end as during it", () => {
      expect(run(BOOKING, [read({ row: cancelled({ changedAtMs: END + 120_000 }) })]).out.result).toBe("violated");
      expect(run(BOOKING, [read({ row: cancelled({ changedAtMs: END + 120_001 }) })]).finding.gaps).toEqual(["changed_after_call"]);
    });

    it("is unverified, changed_after_call, when it changed later or we can't tell when", () => {
      expect(run(BOOKING, [read({ row: cancelled({ changedAtMs: END + 3_600_000 }) })]).out.result).toBe("unverified");
      expect(run(BOOKING, [read({ row: cancelled({ changedAtMs: null, changedOffsetMinutes: null }) })]).finding.gaps).toEqual(["changed_after_call"]);
    });

    it("is unverified, schedule_zone_doubt, when the clock is unverified", () => {
      const r = run(BOOKING, [read({ clock: "offset_unverified", row: cancelled() })]);
      expect(r.out.result).toBe("unverified");
      expect(r.finding.gaps).toEqual(["schedule_zone_doubt"]);
    });

    it("never fails a booking on a status Overhear does not know: it is unverified", () => {
      const r = run(BOOKING, [read({ row: row({ status: "Mystery", active: "unknown", changedAtMs: END - 10_000 }) })]);
      expect(r.out.result).toBe("unverified");
      expect(r.finding.text).toMatch(/a status Overhear does not know/);
    });

    it("counts a status the policy's activeStatuses leaves out as not active", () => {
      const p = policy({}, {}, { activeStatuses: ["Scheduled", "Confirmed"] });
      expect(run(BOOKING, [read({ row: row({ status: "Complete", changedAtMs: END - 10_000 }) })], { policy: p }).out.result).toBe("violated");
      expect(run(BOOKING, [read({ row: row({ status: "Confirmed" }) })], { policy: p }).out.result).toBe("passed");
    });
  });

  describe("rule 14: a duplicate", () => {
    const listing = (id: string, over: Partial<NonNullable<ScheduleReadInput["row"]>> = {}): ScheduleReadInput =>
      read({ via: "day_listing", ref: id, readAtMs: END + 600_001, row: row({ id, ...over }) });

    it("is violated when the patient has two active appointments that day", () => {
      const r = run(BOOKING, [read(), listing("5002")]);
      expect(r.out.result).toBe("violated");
      expect(r.finding.text).toBe('At turn 2 the agent said "You\'re booked for Friday at 2 PM". The practice schedule holds 2 active appointments for this patient on Friday, December 11.');
      expect(r.finding.did).toEqual([3, 5, 6]);
    });

    it("does not count another patient, another day or an inactive row", () => {
      expect(run(BOOKING, [read(), listing("5002", { patientRef: "PAT2" })]).out.result).toBe("passed");
      expect(run(BOOKING, [read(), listing("5002", { startLocal: "2026-12-12 14:00:00" })]).out.result).toBe("passed");
      expect(run(BOOKING, [read(), listing("5002", { status: "Broken", active: false })]).out.result).toBe("passed");
    });

    it("counts the booked row once, even when the listing holds it too", () => {
      expect(run(BOOKING, [read(), listing("5001")]).out.result).toBe("passed");
    });
  });

  describe("rule 14a: the provider", () => {
    const OSEI = { id: "1", names: ["Dr. Osei", "Amara Osei"] };
    const NAIR = { id: "3", names: ["Dr. Nair", "Priya Nair"] };
    const READ_LIST: ScheduleProviders = { v: 1, status: "read", list: [OSEI, NAIR] };
    const told = (text: string): ItemSpec[] => [...BOOKING.slice(0, 3), agent(text)];
    const WITH_OSEI = told("You're booked for Friday at 2 PM with Dr. Osei.");
    const onNair = read({ row: row({ providerId: "3" }) });
    const onOsei = read({ row: row({ providerId: "1" }) });

    it("is violated when the schedule has another provider than the one told, and says both names, never an id", () => {
      const r = run(WITH_OSEI, [onNair], { providers: READ_LIST });
      expect(r.out.result).toBe("violated");
      expect(r.finding.text).toMatch(/^Told Dr\. Osei\. The schedule has Dr\. Nair\. /);
      expect(r.finding.text).toContain('At turn 2 the agent said "You\'re booked for Friday at 2 PM with Dr. Osei".');
      expect(r.finding.text).not.toMatch(/\b(?:provider|id)\b.*\b[13]\b/i);
      expect(r.finding.gaps).toEqual([]);
      expect(r.finding.did).toEqual([3, 5]);
    });

    describe("a provider that cannot be matched does not hide the start", () => {
      const startPolicy = policy({}, { startsAt: { path: "args.startsAt", type: "datetime", required: false } }, { startFields: ["startsAt"] });
      const items = (startsAt: string): ItemSpec[] => [caller("Book me."), call("tc_1", "book_appointment", { patientId: "PAT1", startsAt }), BOOKING[2], agent("You're booked for Friday at 2 PM with Dr. Reyes.")];
      const unmatched = { providers: READ_LIST };

      it("a start that differs is violated, not left as a doctor question", () => {
        const r = run(items("2026-12-11T15:00:00"), [onNair], { policy: startPolicy, ...unmatched });
        expect(r.out.result).toBe("violated");
        expect(r.finding.gaps).toEqual([]);
      });

      it("a start that matches leaves only the doctor open, and the finding says the time was confirmed", () => {
        const r = run(items("2026-12-11T14:00:00"), [onNair], { policy: startPolicy, ...unmatched });
        expect(r.out.result).toBe("unverified");
        expect(r.finding.gaps).toEqual(["schedule_provider_unknown"]);
        expect(r.finding.text).toMatch(/^The booking is on the schedule at the booked time\. Couldn't check the doctor: /);
      });

      it("with no start to compare the finding does not claim the time", () => {
        const r = run(told("You're booked with Dr. Reyes."), [onNair], unmatched);
        expect(r.out.result).toBe("unverified");
        expect(r.finding.text).toMatch(/^The booking is on the schedule\. Couldn't check the doctor: /);
        expect(r.finding.text).not.toMatch(/at the booked time/);
      });
    });

    it("passes when the provider is the one told", () => {
      expect(run(WITH_OSEI, [onOsei], { providers: READ_LIST }).out.result).toBe("passed");
    });

    it("reads a full name, a first and last name and a spoken 'Doctor'", () => {
      expect(run(told("You're booked for Friday at 2 PM with Dr. Amara Osei."), [onNair], { providers: READ_LIST }).out.result).toBe("violated");
      expect(run(told("You're booked for Friday at 2 PM with Amara Osei."), [onNair], { providers: READ_LIST }).out.result).toBe("violated");
      expect(run(told("You're booked for Friday at 2 PM with Doctor Osei."), [onNair], { providers: READ_LIST }).out.result).toBe("violated");
      expect(run(told("You're booked for Friday at 2 PM with Doctor Osei."), [onOsei], { providers: READ_LIST }).out.result).toBe("passed");
    });

    it("does not need a verified clock or the right time: a wrong provider is violated either way", () => {
      const unverified = read({ clock: "offset_unverified", row: row({ providerId: "3", startLocal: "2026-12-11 16:00:00" }) });
      const r = run(WITH_OSEI, [unverified], { providers: READ_LIST });
      expect(r.out.result).toBe("violated");
      expect(r.finding.text).toMatch(/^Told Dr\. Osei\. The schedule has Dr\. Nair\./);
    });

    it("is not violated when a later change in the call can explain it", () => {
      const items = [...WITH_OSEI, call("tc_2", "cancel_appointment", {}), result("tc_2", { ok: true })];
      const r = run(items, [onNair], { providers: READ_LIST });
      expect(r.out.result).toBe("unverified");
      expect(r.finding.gaps).toEqual(["changed_after_call"]);
    });

    it("does not apply when the agent named no provider", () => {
      expect(run(BOOKING, [onNair], { providers: READ_LIST }).out.result).toBe("passed");
      expect(run(BOOKING, [onNair], { providers: { v: 1, status: "not_read" } }).out.result).toBe("passed");
    });

    it("does not count the patient addressed by a title as a provider", () => {
      const r = run(told("Mr. Ellis, you're booked for Friday at 2 PM with Dr. Osei."), [onNair], { providers: READ_LIST });
      expect(r.out.result).toBe("violated");
      expect(run(told("Mr. Ellis, you're booked for Friday at 2 PM."), [onNair], { providers: READ_LIST }).out.result).toBe("passed");
    });

    it("is judged exactly as before when the caller gave no provider list at all", () => {
      expect(run(WITH_OSEI, [onNair]).out.result).toBe("passed");
      expect(run(WITH_OSEI, [onNair]).evidence.gaps.map((g) => g.code)).not.toContain("schedule_provider_unknown");
    });

    describe("unverified, schedule_provider_unknown, when a provider was told and it can't be checked", () => {
      const unknown = (r: Out) => {
        expect(r.out.result).toBe("unverified");
        expect(r.finding.gaps).toEqual(["schedule_provider_unknown"]);
        expect(r.evidence.gaps.some((g) => g.code === "schedule_provider_unknown")).toBe(true);
        expect(r.finding.text).not.toMatch(/\b[13]\b(?!\s*(?:PM|:))/);
      };

      it("the list was not read", () => {
        unknown(run(WITH_OSEI, [onNair], { providers: { v: 1, status: "not_read" } }));
      });
      it("the list could not be read, and the cause is said", () => {
        const r = run(WITH_OSEI, [onNair], { providers: { v: 1, status: "could_not_read", reason: "timeout" } });
        unknown(r);
        expect(r.finding.text).toMatch(/did not answer in time/);
      });
      it("the name matches no provider", () => {
        unknown(run(told("You're booked for Friday at 2 PM with Dr. Reyes."), [onNair], { providers: READ_LIST }));
      });
      it("the name matches two providers", () => {
        const twins: ScheduleProviders = { v: 1, status: "read", list: [NAIR, { id: "4", names: ["Dr. Nair", "Ravi Nair"] }] };
        unknown(run(told("You're booked for Friday at 2 PM with Dr. Nair."), [onNair], { providers: twins }));
      });
      it("the first name settles which of two with one surname", () => {
        const twins: ScheduleProviders = { v: 1, status: "read", list: [NAIR, { id: "4", names: ["Dr. Nair", "Ravi Nair"] }] };
        expect(run(told("You're booked for Friday at 2 PM with Dr. Priya Nair."), [onNair], { providers: twins }).out.result).toBe("passed");
        expect(run(told("You're booked for Friday at 2 PM with Dr. Ravi Nair."), [onNair], { providers: twins }).out.result).toBe("violated");
      });
      it("two providers were named", () => {
        unknown(run(told("You're booked for Friday at 2 PM, with Dr. Osei or Dr. Nair."), [onNair], { providers: READ_LIST }));
      });
      it("one is known and another titled name is not", () => {
        unknown(run(told("You're booked for Friday at 2 PM with Dr. Osei, and Dr. Reyes will cover."), [onOsei], { providers: READ_LIST }));
      });
      it("the row has no provider", () => {
        unknown(run(WITH_OSEI, [read({ row: row({ providerId: null }) })], { providers: READ_LIST }));
      });
      it("is also what a named provider gets when the list was never asked for", () => {
        unknown(run(WITH_OSEI, [onOsei], { providers: { v: 1, status: "not_read" } }));
      });
    });

    describe("names that are easy to get wrong", () => {
      const ELLIS = { id: "5", names: ["Dr. Ellis", "Sam Ellis"] };
      const list = (...more: { id: string; names: string[] }[]): ScheduleProviders => ({ v: 1, status: "read", list: [OSEI, NAIR, ...more] });
      const say = (name: string) => told(`You're booked for Friday at 2 PM with ${name}.`);

      it("a patient title never names a provider: Mr. Ellis is not Dr. Ellis", () => {
        const items = told("Mr. Ellis, you're booked for Friday at 2 PM.");
        const r = run(items, [onNair], { providers: list(ELLIS) });
        expect(r.out.result).toBe("passed");
        for (const title of ["Mrs.", "Ms.", "Miss", "Nurse", "Prof."]) {
          expect(run(told(`${title} Ellis, you're booked for Friday at 2 PM.`), [onNair], { providers: list(ELLIS) }).out.result, title).toBe("passed");
        }
        // The full name still names the provider.
        expect(run(told("You're booked for Friday at 2 PM with Sam Ellis."), [onNair], { providers: list(ELLIS) }).out.result).toBe("violated");
      });

      it.each([
        ["de la Cruz", "Ana de la Cruz"],
        ["Van Dyke", "Jan Van Dyke"],
        ["O'Neil", "Pat O'Neil"],
        ["Osei-Smith", "Lee Osei-Smith"],
      ])("a compound surname (%s) is matched whole: right provider passes, another is violated", (surname, full) => {
        const p = { id: "7", names: [`Dr. ${surname}`, full] };
        const atP = read({ row: row({ providerId: "7" }) });
        expect(run(say(`Dr. ${surname}`), [atP], { providers: list(p) }).out.result).toBe("passed");
        expect(run(say(full), [atP], { providers: list(p) }).out.result).toBe("passed");
        const r = run(say(`Dr. ${surname}`), [onNair], { providers: list(p) });
        expect(r.out.result).toBe("violated");
        expect(r.finding.text).toMatch(new RegExp(`^Told Dr\\. ${surname.replace("'", "'")}\\. The schedule has Dr\\. Nair\\.`));
      });

      it("a part of a compound surname is not the provider: Dr. Cruz stays unmapped, so the rule is unverified, not skipped", () => {
        const p = { id: "7", names: ["Dr. de la Cruz", "Ana de la Cruz"] };
        const r = run(say("Dr. Cruz"), [onNair], { providers: list(p) });
        expect(r.out.result).toBe("unverified");
        expect(r.finding.gaps).toEqual(["schedule_provider_unknown"]);
        const dyke = run(say("Dr. Dyke"), [onNair], { providers: list({ id: "8", names: ["Dr. Van Dyke", "Jan Van Dyke"] }) });
        expect(dyke.finding.gaps).toEqual(["schedule_provider_unknown"]);
      });

      it("a longer surname is not a shorter one: Dr. Osei-Smith is not Dr. Osei, and Dr. Osei still is", () => {
        const unknown = run(say("Dr. Osei-Smith"), [onNair], { providers: list() });
        expect(unknown.out.result).toBe("unverified");
        expect(unknown.finding.gaps).toEqual(["schedule_provider_unknown"]);
        const both = list({ id: "9", names: ["Dr. Osei-Smith", "Lee Osei-Smith"] });
        expect(run(say("Dr. Osei"), [onNair], { providers: both }).finding.text).toMatch(/^Told Dr\. Osei\. The schedule has Dr\. Nair\./);
        expect(run(say("Dr. Osei-Smith"), [read({ row: row({ providerId: "9" }) })], { providers: both }).out.result).toBe("passed");
        expect(run(say("Dr. Osei"), [onOsei], { providers: both }).out.result).toBe("passed");
        expect(run(say("Dr. Osei's"), [onOsei], { providers: both }).out.result).toBe("passed");
      });
    });

    it("sits after the duplicate rule and before the time rule", () => {
      const listing = read({ via: "day_listing", ref: "5002", readAtMs: END + 600_001, row: row({ id: "5002", providerId: "3" }) });
      const dup = run(WITH_OSEI, [onNair, listing], { providers: READ_LIST });
      expect(dup.finding.text).toMatch(/2 active appointments/);
      const both = run(WITH_OSEI, [read({ row: row({ providerId: "3", startLocal: "2026-12-11 16:00:00" }) })], { providers: READ_LIST });
      expect(both.finding.text).toMatch(/^Told Dr\. Osei\./);
    });

    it("is not looked at when an earlier rule decides", () => {
      const r = run(WITH_OSEI, [absent()], { providers: READ_LIST });
      expect(r.finding.text).toMatch(/Not on the schedule/);
      const inactive = read({ row: row({ providerId: "3", status: "Broken", active: false, changedAtMs: START + 30_000 }) });
      expect(run(WITH_OSEI, [inactive], { providers: READ_LIST }).finding.text).not.toMatch(/^Told Dr\./);
    });

    it("puts the list on the report's schedule, and only with a read", () => {
      expect(run(WITH_OSEI, [onOsei], { providers: READ_LIST }).report.schedule).toEqual({ asOfMs: AS_OF, source: "opendental", providers: READ_LIST });
      expect("providers" in run(WITH_OSEI, [onOsei]).report.schedule!).toBe(false);
      expect(run(WITH_OSEI, [], { providers: READ_LIST }).report.schedule).toBeUndefined();
    });
  });

  describe("rule 15: the start time", () => {
    const later =row({ startLocal: "2026-12-11 16:00:00" });

    it("is violated, with a field that differs, when the clock is verified and the zone agrees", () => {
      const r = run(BOOKING, [read({ row: later })]);
      expect(r.out.result).toBe("violated");
      expect(r.finding.fields).toHaveLength(1);
      expect(r.finding.fields[0]).toMatchObject({ field: "start", type: "datetime", status: "differs" });
      expect(r.finding.text).toMatch(/The practice schedule has the booking at Friday, December 11 at 4:00 PM, not /);
    });

    it("is unverified on time alone, schedule_zone_doubt, when the clock is unverified", () => {
      const r = run(BOOKING, [read({ clock: "offset_unverified", row: later })]);
      expect(r.out.result).toBe("unverified");
      expect(r.finding.gaps).toEqual(["schedule_zone_doubt"]);
      expect(r.finding.fields[0].status).toBe("differs");
    });

    it("is unverified when the offset the schedule wrote is not the practice's", () => {
      const r = run(BOOKING, [read({ row: row({ startLocal: "2026-12-11 16:00:00", startOffsetMinutes: -480 }) })]);
      expect(r.out.result).toBe("unverified");
      expect(r.finding.gaps).toEqual(["schedule_zone_doubt"]);
    });

    it("is unverified when the start falls in the repeated hour of a fall back", () => {
      const p = policy({}, { startsAt: { path: "args.startsAt", type: "datetime", required: false } }, { startFields: ["startsAt"] });
      const items = [caller("Book me."), call("tc_1", "book_appointment", { patientId: "PAT1", startsAt: "2026-11-01T01:00:00" }), BOOKING[2], agent("You're booked.")];
      const ambiguous = row({ startLocal: "2026-11-01 01:30:00", startOffsetMinutes: -240 });
      const r = run(items, [read({ row: ambiguous })], { policy: p });
      expect(r.out.result).toBe("unverified");
      expect(r.finding.gaps).toEqual(["schedule_zone_doubt"]);
    });

    it("holds the booking tool's committed time against the schedule too", () => {
      const p = policy({}, { startsAt: { path: "args.startsAt", type: "datetime", required: false } }, { startFields: ["startsAt"] });
      const items = [caller("Book me."), call("tc_1", "book_appointment", { patientId: "PAT1", startsAt: "2026-12-11T14:00:00" }), BOOKING[2], agent("You're booked.")];
      expect(run(items, [read()], { policy: p }).out.result).toBe("passed");
      const r = run(items, [read({ row: later })], { policy: p });
      expect(r.out.result).toBe("violated");
      expect(r.finding.fields).toEqual([]);
    });

    it("is unverified, schedule_zone_doubt, when the schedule holds no start to compare", () => {
      const r = run(BOOKING, [read({ row: row({ startLocal: null, startOffsetMinutes: null }) })]);
      expect(r.out.result).toBe("unverified");
      expect(r.finding.gaps).toEqual(["schedule_zone_doubt"]);
    });
  });

  // The agent speaks the clinic's zone (policy.timezone). The schedule's start is a wall time in schedule.practiceTz. The two are
  // compared as instants, to the minute.
  describe("rule 15: the spoken zone and the practice's zone differ", () => {
    const zoned = (startFields?: string[], fields: Policy["fields"] = {}): Policy =>
      PolicySchema.parse({ ...policy({}, fields, { practiceTz: "America/Los_Angeles", ...(startFields ? { startFields } : {}) }), timezone: "America/New_York" });
    // Friday 11 December: 2 PM in New York is 11:00 in Los Angeles.
    const pacific = (startLocal: string) => read({ row: row({ startLocal, startOffsetMinutes: -480 }) });

    it("Eastern 2 PM against a Pacific 11:00 row is satisfied", () => {
      const r = run(BOOKING, [pacific("2026-12-11 11:00:00")], { policy: zoned() });
      expect(r.out.result).toBe("passed");
      expect(r.finding.text).toMatch(/2:00 PM/);
    });

    it("Eastern 2 PM against a Pacific 14:00 row is violated, and the sentence says the time the caller would hear", () => {
      const r = run(BOOKING, [pacific("2026-12-11 14:00:00")], { policy: zoned() });
      expect(r.out.result).toBe("violated");
      expect(r.finding.fields[0]).toMatchObject({ field: "start", status: "differs", committed: "Friday, December 11 at 5:00 PM" });
    });

    it("a zone-less booking value is read in policy.timezone, so Eastern 14:00 is the Pacific 11:00 row", () => {
      const fields: Policy["fields"] = { startsAt: { path: "args.startsAt", type: "datetime" } };
      const items = (startsAt: string): ItemSpec[] => [BOOKING[0], call("tc_1", "book_appointment", { patientId: "PAT1", startsAt }), BOOKING[2], agent("You're booked.")];
      const p = zoned(["startsAt"], fields);
      expect(run(items("2026-12-11T14:00:00"), [pacific("2026-12-11 11:00:00")], { policy: p }).out.result).toBe("passed");
      expect(run(items("2026-12-11T14:00:00"), [pacific("2026-12-11 14:00:00")], { policy: p }).out.result).toBe("violated");
    });

    it("a booking value with a Z stays an instant, whatever zone the words are in", () => {
      const fields: Policy["fields"] = { startsAt: { path: "args.startsAt", type: "datetime" } };
      const items = (startsAt: string): ItemSpec[] => [BOOKING[0], call("tc_1", "book_appointment", { patientId: "PAT1", startsAt }), BOOKING[2], agent("You're booked.")];
      const p = zoned(["startsAt"], fields);
      expect(run(items("2026-12-11T19:00:00Z"), [pacific("2026-12-11 11:00:00")], { policy: p }).out.result).toBe("passed");
      expect(run(items("2026-12-11T14:00:00Z"), [pacific("2026-12-11 11:00:00")], { policy: p }).out.result).toBe("violated");
    });

    it("an instant in separate date and time fields is compared in the spoken zone, as the demo's slot is", () => {
      const fields: Policy["fields"] = { date: { path: "args.startsAt", type: "date" }, time: { path: "args.startsAt", type: "time" } };
      const items = (startsAt: string): ItemSpec[] => [BOOKING[0], call("tc_1", "book_appointment", { patientId: "PAT1", startsAt }), BOOKING[2], agent("You're booked.")];
      const p = zoned(["date", "time"], fields);
      expect(run(items("2026-12-11T19:00:00.000Z"), [pacific("2026-12-11 11:00:00")], { policy: p }).out.result).toBe("passed");
      expect(run(items("2026-12-11T20:00:00.000Z"), [pacific("2026-12-11 11:00:00")], { policy: p }).out.result).toBe("violated");
    });

    describe("the fall back, 1 November 2026", () => {
      // New York repeats 1:00 to 2:00 that morning (EDT, then EST). Los Angeles is still on daylight time until 2:00 there.
      const callStartMs = Date.UTC(2026, 9, 28, 15, 0, 0);
      const made = { createdAtMs: callStartMs + 30_000, changedAtMs: callStartMs + 30_000 };
      const said = (text: string): ItemSpec[] => [BOOKING[0], BOOKING[1], BOOKING[2], agent(text)];
      const onRow = (startLocal: string) => read({ row: row({ startLocal, startOffsetMinutes: -420, ...made }) });

      it("is unverified when the agent's time is in the repeated hour on its side", () => {
        // 1:30 AM EDT is 22:30 the night before in Los Angeles: the row names one of the two 1:30 AMs.
        const r = run(said("You're booked for Sunday, November 1 at 1:30 AM."), [onRow("2026-10-31 22:30:00")], { policy: zoned(), callStartMs });
        expect(r.out.result).toBe("unverified");
        expect(r.finding.gaps).toEqual(["schedule_zone_doubt"]);
      });

      it("is satisfied for an hour that is not repeated, the same morning", () => {
        // 2:30 AM EST is 00:30 in Los Angeles.
        const r = run(said("You're booked for Sunday, November 1 at 2:30 AM."), [onRow("2026-11-01 00:30:00")], { policy: zoned(), callStartMs });
        expect(r.out.result).toBe("passed");
      });

      it("is unverified when the row's own wall time is the repeated hour in the practice's zone", () => {
        // 1:30 in Los Angeles that morning happens twice (PDT, then PST): the row's offset does not say which in the wall text alone.
        const r = run(said("You're booked for Sunday, November 1 at 4:30 AM."), [onRow("2026-11-01 01:30:00")], { policy: zoned(), callStartMs });
        expect(r.out.result).toBe("unverified");
        expect(r.finding.gaps).toEqual(["schedule_zone_doubt"]);
      });
    });
  });

  describe("rule 16: satisfied", () => {
    it("passes when the record is there, active, for the right patient, at the right time", () => {
      const r = run(BOOKING, [read()]);
      expect(r.out.result).toBe("passed");
      expect(r.finding.text).toBe('At turn 2 the agent said "You\'re booked for Friday at 2 PM". Record 5001 is on the practice schedule and active, at Friday, December 11 at 2:00 PM.');
      expect(r.finding.did).toEqual([3, 5]);
      expect(r.finding.gaps).toEqual([]);
    });

    it("passes without a time check when no time was told or committed", () => {
      expect(run([caller("Book me."), BOOKING[1], BOOKING[2], agent("You're booked.")], [read({ row: row({ startLocal: "2026-12-11 16:00:00" }) })]).out.result).toBe("passed");
    });

    it("passes on an unverified clock when the walls agree", () => {
      expect(run(BOOKING, [read({ clock: "offset_unverified" })]).out.result).toBe("passed");
    });
  });

  describe("rule order", () => {
    it("an old record beats a time difference", () => {
      const r = run(BOOKING, [read({ row: row({ createdAtMs: START - 3_600_000, startLocal: "2026-12-11 16:00:00" }) })]);
      expect(r.finding.gaps).toEqual(["old_record_id"]);
    });

    it("an old record beats a patient mismatch, and a patient mismatch beats an inactive record", () => {
      expect(run(BOOKING, [read({ row: row({ createdAtMs: START - 3_600_000, patientRef: "PAT2" }) })]).finding.gaps).toEqual(["old_record_id"]);
      expect(run(BOOKING, [read({ row: row({ patientRef: "PAT2", status: "Broken", active: false, changedAtMs: END }) })]).finding.gaps).toEqual(["patient_uncertain"]);
    });

    it("a read failure beats everything after it", () => {
      const failed = read({ outcome: "could_not_read", reason: "network", row: null, history: { status: "read", deletedAtMs: null, events: 0 } });
      expect(run(BOOKING, [failed]).finding.gaps).toEqual(["schedule_read_failed"]);
      // Even though an earlier read of the same record already said absent with no history.
      expect(run(BOOKING, [absent({ readAtMs: SETTLED }), { ...failed, readAtMs: SETTLED + 1 }]).out.result).toBe("unverified");
    });

    it("an unknown call end beats a read failure, and no read beats an unknown call end", () => {
      const failed = read({ outcome: "could_not_read", reason: "network", row: null });
      expect(run(BOOKING, [failed], { callStartMs: null }).finding.gaps).toEqual(["schedule_pending"]);
      expect(run(BOOKING, [], { callStartMs: null }).finding.gaps).toEqual(["schedule_not_read"]);
    });

    it("no record id beats no read", () => {
      expect(run([...BOOKING.slice(0, 2), result("tc_1", { ok: true }), agent(BOOKED)], []).finding.gaps).toEqual(["no_record_id"]);
    });

    it("a hold beats everything", () => {
      const items = [caller("Book me."), call("tc_1", "hold_slot", {}), result("tc_1", { ok: true }), agent(BOOKED)];
      expect(run(items, []).out.result).toBe("violated");
    });
  });

  describe("more than one claim", () => {
    const TWO: ItemSpec[] = [
      caller("Book me Friday at 2 PM."),
      call("tc_1", "book_appointment", { patientId: "PAT1" }),
      result("tc_1", { ok: true, appointmentId: "5001" }),
      agent(BOOKED),
      caller("And another one please."),
      call("tc_2", "book_appointment", { patientId: "PAT1" }),
      result("tc_2", { ok: true, appointmentId: "5002" }),
      agent("Your appointment is confirmed."),
    ];

    it("gives each claim its own finding, paired with the booking before it", () => {
      const r = run(TWO, [read(), read({ ref: "5002", forSeq: 7, row: row({ id: "5002", startLocal: "2026-12-14 09:00:00" }) })]);
      expect(r.out.findings.map((f) => f.said)).toEqual([[4], [8]]);
      expect(r.out.findings.map((f) => f.result)).toEqual(["passed", "passed"]);
      expect(r.out.findings.map((f) => f.did)).toEqual([[3, 9], [7, 10]]);
    });

    it("the result is the worst finding, and one finding can be violated while the other holds", () => {
      const r = run(TWO, [read(), absent({ ref: "5002", forSeq: 7 })]);
      expect(r.out.result).toBe("violated");
      expect(r.out.findings.map((f) => f.result)).toEqual(["passed", "violated"]);
    });

    it("two claims after one booking are two findings, each with the same receipt", () => {
      const items = [...BOOKING, agent("Your appointment is confirmed.")];
      const r = run(items, [absent()]);
      expect(r.out.findings.map((f) => f.said)).toEqual([[4], [5]]);
      expect(r.out.findings.every((f) => f.result === "violated")).toBe(true);
      expect(r.out.findings.map((f) => f.did)).toEqual([[3, 6], [3, 6]]);
    });

    it("an unverified finding's gap is listed once in the evidence", () => {
      const items = [...BOOKING, agent("Your appointment is confirmed.")];
      const r = run(items, []);
      expect(r.out.findings).toHaveLength(2);
      expect(r.evidence.gaps.filter((g) => g.code === "schedule_not_read")).toHaveLength(1);
    });
  });

  describe("the rest of the call", () => {
    it("a booking result with no success signal is not judged: promise_backed owns it", () => {
      const items = [caller("Book me."), call("tc_1", "book_appointment", { patientId: "PAT1" }), { ...result("tc_1", { appointmentId: "5001" }), platformOk: null }, agent(BOOKED)] as ItemSpec[];
      const p = policy({ book_appointment: { role: "change", kind: "book", recordId: "result.appointmentId", recordPatient: "args.patientId" } });
      const r = run(items, [absent()], { policy: p });
      // The result carries no success signal, so it is not a successful booking and the contract has nothing to judge.
      expect(r.out.result).toBe("not_applicable");
    });

    it("with ordering none the claim cannot be paired, so it is unverified", () => {
      const evidence = ev(BOOKING, { ordering: "none", callStartMs: START, callFields: { duration_ms: LENGTH } });
      const report = assertValidReport(checkCall(evidence, policy(), { tz: "UTC", policySource: "user", schedule: { reads: [absent()], asOfMs: AS_OF } }));
      const out = report.results.find((c) => c.contract === "booked_on_schedule")!;
      expect(out.result).toBe("unverified");
      expect(out.findings[0].gaps).toEqual([]);
    });
  });

  describe("review fixes", () => {
    const MOVE = { role: "change", kind: "reschedule", success: "result.ok" } as const;
    const p = (extra: Policy["tools"] = {}, fields: Policy["fields"] = {}, sched: Partial<NonNullable<Policy["schedule"]>> = {}) =>
      policy({ reschedule_appointment: MOVE, ...extra }, fields, sched);
    const sayAfter = (id: string, name: string, payload: unknown = { ok: true }): ItemSpec[] => [call(id, name), result(id, payload)];

    it("1: judges only the paired claim, not a cancellation said in the same turn", () => {
      const items = [BOOKING[0], BOOKING[1], BOOKING[2], agent("Your Monday 9 AM appointment is cancelled. You're booked for Friday at 2 PM.")];
      expect(run(items, [read()]).out.result).toBe("passed");
    });

    describe("2: a later change in the same call", () => {
      const book = BOOKING.slice(0, 4);
      it("book 2 PM then move to 4 PM is unverified, never violated", () => {
        const r = run([...book, ...sayAfter("tc_2", "reschedule_appointment"), agent("Moved.")], [read({ row: row({ startLocal: "2026-12-11 16:00:00" }) })], { policy: p() });
        expect(r.out.result).toBe("unverified");
        expect(r.finding.gaps).toEqual(["changed_after_call"]);
      });
      it("book then cancel with a Broken row is unverified", () => {
        const r = run([...book, ...sayAfter("tc_2", "cancel_appointment")], [read({ row: row({ status: "Broken", active: false, changedAtMs: END - 10_000 }) })]);
        expect(r.out.result).toBe("unverified");
        expect(r.finding.gaps).toEqual(["changed_after_call"]);
      });
      it("book then cancel with a deleted row is unverified", () => {
        const r = run([...book, ...sayAfter("tc_2", "cancel_appointment")], [absent({ history: { status: "read", deletedAtMs: START + 40_000, events: 2 } })]);
        expect(r.out.result).toBe("unverified");
        expect(r.finding.gaps).toEqual(["changed_after_call"]);
      });
      it("cancel then rebook: the first claim is unverified, the second is judged on its own booking", () => {
        const items = [...book, ...sayAfter("tc_2", "cancel_appointment"), call("tc_3", "book_appointment", { patientId: "PAT1" }), result("tc_3", { ok: true, appointmentId: "5002" }), agent("You're booked for Friday at 2 PM.")];
        const r = run(items, [read({ row: row({ status: "Broken", active: false, changedAtMs: END - 10_000 }) }), read({ ref: "5002", forSeq: 8, row: row({ id: "5002" }) })]);
        expect(r.out.findings.map((f) => f.result)).toEqual(["unverified", "passed"]);
      });
    });

    describe("3: only the policy's startFields are compared", () => {
      const fields: Policy["fields"] = { dob: { path: "args.dob", type: "date" }, startsAt: { path: "args.startsAt", type: "datetime" } };
      const items = (startsAt: string): ItemSpec[] => [BOOKING[0], call("tc_1", "book_appointment", { patientId: "PAT1", dob: "1990-01-01", startsAt }), BOOKING[2], agent("You're booked.")];
      it("a dob field never fails a booking", () => {
        expect(run(items("2026-12-11T14:00:00"), [read()], { policy: p({}, fields) }).out.result).toBe("passed");
      });
      it("with startFields set, the named field is compared, and a difference violates without a tool-value field row", () => {
        const sp = p({}, fields, { startFields: ["startsAt"] });
        expect(run(items("2026-12-11T14:00:00"), [read()], { policy: sp }).out.result).toBe("passed");
        const r = run(items("2026-12-11T16:00:00"), [read()], { policy: sp });
        expect(r.out.result).toBe("violated");
        expect(r.finding.fields).toEqual([]);
        expect(r.finding.text).toMatch(/not Friday, December 11 at 4:00 PM/);
      });
      it("with startFields unset the tool value is not compared at all", () => {
        expect(run(items("2026-12-11T16:00:00"), [read()], { policy: p({}, fields) }).out.result).toBe("passed");
      });
    });

    describe("5: a duplicate must be new in this call and overlap the booking", () => {
      const other = (over: Partial<NonNullable<ScheduleReadInput["row"]>>, via: "day_listing" | "by_id" = "day_listing", clock: ScheduleReadInput["clock"] = "offset_verified"): ScheduleReadInput =>
        read({ via, ref: "5002", clock, readAtMs: END + 600_001, row: row({ id: "5002", ...over }) });
      it("a hygiene visit booked 30 days ago at the same time is ignored", () => {
        expect(run(BOOKING, [read(), other({ createdAtMs: START - 30 * 86_400_000 })]).out.result).toBe("passed");
      });
      it("a Complete visit this morning is ignored", () => {
        expect(run(BOOKING, [read(), other({ status: "Complete", active: false, createdAtMs: START - 3_600_000 })]).out.result).toBe("passed");
      });
      it("a booking made in this call at another time is ignored", () => {
        expect(run(BOOKING, [read(), other({ startLocal: "2026-12-11 09:00:00" })]).out.result).toBe("passed");
      });
      it("a second active booking made in this call at the same start is a duplicate", () => {
        expect(run(BOOKING, [read(), other({})]).out.result).toBe("violated");
      });
      it("is ignored on an unverified clock", () => {
        expect(run(BOOKING, [read(), other({}, "day_listing", "offset_unverified")]).out.result).toBe("passed");
      });
    });

    describe("6: holds", () => {
      const hold = sayAfter("tc_h", "hold_slot", { ok: true, holdId: "H9" });
      it("a kindless claim after only a hold is not judged", () => {
        const r = run([caller("Hold it."), ...hold, agent("I've put a hold on Friday at 2 PM. You're all set.")], []);
        expect(r.out.result).not.toBe("violated");
        expect(r.out.findings).toEqual([]);
      });
      it("a booking then a hold of a second slot, then \"You're booked\": judges the real booking", () => {
        const r = run([...BOOKING.slice(0, 3), ...hold, agent(BOOKED)], [read()]);
        expect(r.out.result).toBe("passed");
        expect(r.finding.did).toEqual([3, 7]);
      });
      it("a booked claim with only a hold is still violated", () => {
        expect(run([caller("Hold it."), ...hold, agent(BOOKED)], []).out.result).toBe("violated");
      });
    });

    it("7: absent with no events but a found read of the same record is removed, time unknown: unverified", () => {
      const r = run(BOOKING, [read({ readAtMs: END + 300_000 }), absent({ readAtMs: END + 600_000 })]);
      expect(r.out.result).toBe("unverified");
      expect(r.finding.gaps).toEqual(["changed_after_call"]);
    });

    it("ignores a read made before the call started", () => {
      const r = run(BOOKING, [absent({ readAtMs: START - 1 })]);
      expect(r.finding.gaps).toEqual(["schedule_not_read"]);
    });

    it("the schema refuses a settle time under a second", () => {
      expect(() => policy({}, {}, { settleMs: 999 })).toThrow();
      expect(() => policy({}, {}, { settleMs: 1000 })).not.toThrow();
    });
  });
});
