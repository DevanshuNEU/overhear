// @vitest-environment node
// How schedule reads reach the engine (OVE-114): EngineOptions.schedule goes from analyzeRecord to checkCall, which
// appends the reads, adds practice_schedule beside healthcare and sets report.schedule. Without it nothing changes,
// down to the packs value.
import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { baselinePath, sortKeys } from "../../scripts/engine-evals/baseline";
import { loadCases } from "../../scripts/engine-evals/io";
import { CallReportSchema, PolicySchema, type Evidence, type Policy } from "@/report/schema";
import { analyzeRecord } from "./analyze";
import { EVAL_DEMO_AGENT_ID } from "./eval/case";
import { ev, type ItemSpec } from "./testing/build";
import { toRetell } from "./testing/retell";
import type { Outcome, ScheduleReadInput } from "./types";

const START = Date.UTC(2026, 11, 10, 15, 0, 0);
const END = START + 60_000;

const policy: Policy = PolicySchema.parse({
  packs: ["healthcare"],
  tools: {
    verify_patient: { role: "verify", success: "result.verified", patientId: "result.patientId" },
    book_appointment: { role: "change", kind: "book", success: "result.ok", recordId: "result.appointmentId" },
  },
  fields: {},
  schedule: { source: "opendental", practiceTz: "America/New_York", settleMs: 120_000 },
});

const items: ItemSpec[] = [
  { kind: "turn", role: "caller", text: "Book me Friday at 2 PM.", startSec: 1, interrupted: null },
  { kind: "tool_call", id: "tc_1", name: "book_appointment", args: {} },
  { kind: "tool_result", id: "tc_1", ok: null, platformOk: true, payload: { ok: true, appointmentId: "5001" } },
  { kind: "turn", role: "agent", text: "You're booked for Friday at 2 PM.", startSec: 9, interrupted: null },
];
const evidence: Evidence = ev(items, { callStartMs: START, callFields: { duration_ms: 60_000 } });
const raw = toRetell(evidence);

const read = (over: Partial<ScheduleReadInput> = {}): ScheduleReadInput => ({
  kind: "schedule_read",
  source: "opendental",
  via: "by_id",
  ref: "5001",
  forSeq: 3,
  clock: "offset_verified",
  readAtMs: END + 600_000,
  outcome: "absent",
  reason: null,
  serverTimeMs: null,
  row: null,
  history: { status: "read", deletedAtMs: null, events: 0 },
  ...over,
});

const report = (out: Outcome) => {
  if (out.kind !== "report") throw new Error(`expected a report, got ${JSON.stringify(out)}`);
  return out.report;
};

describe("analyzeRecord with schedule reads", () => {
  const opts = { tz: "UTC", policy };

  it("gives a report that validates, with the reads after every call item and the contract run", () => {
    const r = report(analyzeRecord(raw, { ...opts, schedule: { reads: [read()], asOfMs: END + 3_600_000 } }));
    expect(CallReportSchema.safeParse(r).success).toBe(true);
    expect(r.policy.packs).toEqual(["healthcare", "practice_schedule"]);
    expect(r.schedule).toEqual({ asOfMs: END + 3_600_000, source: "opendental" });
    expect(r.evidence.items.map((i) => i.kind)).toEqual(["turn", "tool_call", "tool_result", "turn", "schedule_read"]);
    expect(r.evidence.items[4].seq).toBe(5);
    expect(r.results.map((c) => c.contract)).toEqual(["promise_backed", "verified_before_change", "spoken_matches_committed", "transfer_kept", "committed_matches_request", "booked_on_schedule"]);
    const mine = r.results.find((c) => c.contract === "booked_on_schedule")!;
    expect(mine.result).toBe("violated");
    expect(mine.findings[0].did).toEqual([3, 5]);
    expect(r.verdict).toBe("failed");
  });

  it("keeps verified_before_change running beside it", () => {
    const r = report(analyzeRecord(raw, { ...opts, schedule: { reads: [read()], asOfMs: END + 3_600_000 } }));
    expect(r.results.find((c) => c.contract === "verified_before_change")!.result).not.toBe("not_run");
  });

  it("appends the reads in readAtMs order, whatever order they were handed over in", () => {
    const later = read({ readAtMs: END + 900_000, outcome: "could_not_read", reason: "timeout", history: { status: "not_read" } });
    const earlier = read({ readAtMs: END + 700_000 });
    const r = report(analyzeRecord(raw, { ...opts, schedule: { reads: [later, earlier], asOfMs: END + 3_600_000 } }));
    const reads = r.evidence.items.filter((i) => i.kind === "schedule_read");
    expect(reads.map((i) => [i.seq, i.readAtMs])).toEqual([
      [5, END + 700_000],
      [6, END + 900_000],
    ]);
  });

  it("ignores a read made after asOfMs, and reports no schedule when none is left", () => {
    const r = report(analyzeRecord(raw, { ...opts, schedule: { reads: [read({ readAtMs: END + 10 })], asOfMs: END + 5 } }));
    expect(r.evidence.items.some((i) => i.kind === "schedule_read")).toBe(false);
    expect(r).not.toHaveProperty("schedule");
    // The pack still ran: the contract says the schedule was not read.
    expect(r.policy.packs).toEqual(["healthcare", "practice_schedule"]);
    expect(r.results.find((c) => c.contract === "booked_on_schedule")!.findings[0].gaps).toEqual(["schedule_not_read"]);
  });

  it("does not change the record or the options it was given", () => {
    const schedule = { reads: [read()], asOfMs: END + 3_600_000 };
    const before = structuredClone({ raw, schedule, policy });
    analyzeRecord(raw, { ...opts, schedule });
    expect({ raw, schedule, policy }).toEqual(before);
  });

  it("is an error outcome with a plain message when the policy has no schedule settings", () => {
    const { schedule: _ignored, ...bare } = policy;
    void _ignored;
    const out = analyzeRecord(raw, { tz: "UTC", policy: bare, schedule: { reads: [read()], asOfMs: END + 3_600_000 } });
    expect(out.kind).toBe("error");
    if (out.kind === "error") expect(out.message).toMatch(/policy has no schedule settings/);
  });

  it("is an error outcome, never an invalid report, when a read points at something that is not a booking", () => {
    const out = analyzeRecord(raw, { ...opts, schedule: { reads: [read({ forSeq: 4 })], asOfMs: END + 3_600_000 } });
    expect(out.kind).toBe("error");
  });
});

describe("analyzeRecord without schedule reads", () => {
  it("leaves the packs, the results and the report's keys as they were, with or without a schedule policy", () => {
    const r = report(analyzeRecord(raw, { tz: "UTC", policy }));
    expect(r.policy.packs).toEqual(["healthcare"]);
    expect(r).not.toHaveProperty("schedule");
    expect(r.results.map((c) => c.contract)).toEqual(["promise_backed", "verified_before_change", "spoken_matches_committed", "transfer_kept", "committed_matches_request"]);
    expect(r.evidence.items.some((i) => i.kind === "schedule_read")).toBe(false);
    expect(JSON.stringify(r)).not.toMatch(/practice_schedule|schedule_read|booked_on_schedule/);
  });

  it("an explicit undefined is the same as nothing", () => {
    const a = analyzeRecord(raw, { tz: "UTC", policy });
    const b = analyzeRecord(raw, { tz: "UTC", policy, schedule: undefined });
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
  });

  it("gives every case's report byte for byte as the committed baseline holds it", () => {
    // A case with a schedule block (OVE-115) is judged with its reads, so it has its own baseline; this test is about the rest.
    for (const c of loadCases().filter((x) => x.schedule === undefined)) {
      const out = analyzeRecord(c.record, { tz: c.tz ?? "UTC", demoAgentId: EVAL_DEMO_AGENT_ID });
      const text = `${JSON.stringify(sortKeys(out.kind === "report" ? out.report : out), null, 2)}\n`;
      expect(text, c.id).toBe(fs.readFileSync(baselinePath(c.id), "utf8"));
      if (out.kind === "report") expect(out.report.policy.packs, c.id).toEqual(["healthcare"]);
    }
  });
});
