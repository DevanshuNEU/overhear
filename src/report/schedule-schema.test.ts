// @vitest-environment node
// The schedule_read evidence item, the practice_schedule pack and the schedule fields of the policy and the report
// (OVE-112). Every addition is optional, so reports stored before it still parse and serialize unchanged.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CallReportSchema, GAP_CODES, type CallReport } from "./schema";
import { SAMPLE_REPORTS, failedSample, passedSample } from "./samples";

// The tests edit plain objects the way a stored report would be edited, so they work on loose records.
type Loose = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const clone = <T>(v: T): T => structuredClone(v);
/** Every validation problem as "path: message", or an empty list when the report is valid. */
const issues = (report: unknown) => {
  const r = CallReportSchema.safeParse(report);
  return r.success ? [] : r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
};

const ROW = {
  id: "5012",
  patientRef: "77",
  status: "Scheduled",
  active: true as boolean | "unknown",
  startLocal: "2026-12-14 09:30:00" as string | null,
  startOffsetMinutes: -480 as number | null,
  createdAtMs: 1_765_000_000_000 as number | null,
  changedAtMs: 1_765_000_100_000 as number | null,
  providerId: "3" as string | null,
  operatory: "2" as string | null,
};

/** The id of the first tool call in a report. */
const toolCallId = (r: Loose) => r.evidence.items.find((i: Loose) => i.kind === "tool_call").id as string;

/** A found schedule_read for the report's first tool call; pass fields to change it. The seq is set when it is added. */
const read = (r: Loose, over: Loose = {}): Loose => ({
  kind: "schedule_read",
  seq: 0,
  source: "opendental",
  ref: "5012",
  forToolCallId: toolCallId(r),
  readAtMs: 1_765_000_200_000,
  outcome: "found",
  reason: null,
  serverTimeMs: 1_765_000_200_000,
  row: ROW,
  history: null,
  ...over,
});

/** The passed sample with the practice_schedule pack and its contract, and the given reads appended in order. */
function withSchedule(make: (r: Loose) => Loose[] = () => []): Loose {
  const r = clone(passedSample) as Loose;
  r.policy.packs = ["healthcare", "practice_schedule"];
  r.results.push({ contract: "booked_on_schedule", result: "not_applicable", findings: [] });
  for (const item of make(r)) r.evidence.items.push({ ...item, seq: r.evidence.items.length + 1 });
  return r;
}

describe("schedule_read evidence", () => {
  const outcomes: [string, Loose][] = [
    ["found", {}],
    ["found, with a history that shows a delete", { history: { deletedAtMs: 1_765_000_300_000, events: 2 } }],
    ["absent", { outcome: "absent", row: null, serverTimeMs: null, history: { deletedAtMs: null, events: 0 } }],
    ["pending_insert", { outcome: "pending_insert", row: null, serverTimeMs: null }],
    ["could_not_read", { outcome: "could_not_read", reason: "timeout", row: null, serverTimeMs: null }],
    [
      "found, with no start, no times, no provider and an unknown active",
      { row: { ...ROW, active: "unknown", startLocal: null, startOffsetMinutes: null, createdAtMs: null, changedAtMs: null, providerId: null, operatory: null } },
    ],
  ];

  it.each(outcomes)("%s round trips", (_name, over) => {
    const r = withSchedule((x) => [read(x, over)]);
    expect(issues(r)).toEqual([]);
    expect(CallReportSchema.parse(JSON.parse(JSON.stringify(r)))).toEqual(r);
  });

  it("accepts several reads, one per tool call or record", () => {
    const r = withSchedule((x) => [read(x), read(x, { ref: "5013", outcome: "absent", row: null, serverTimeMs: null })]);
    expect(issues(r)).toEqual([]);
  });

  it("rejects a found read with no row", () => {
    expect(issues(withSchedule((x) => [read(x, { row: null })])).join("\n")).toMatch(/found read needs its row/);
  });

  it("rejects a row on a read that is not found", () => {
    expect(issues(withSchedule((x) => [read(x, { outcome: "absent" })])).join("\n")).toMatch(/only a found read has a row/);
  });

  it("rejects could_not_read with no reason", () => {
    const r = withSchedule((x) => [read(x, { outcome: "could_not_read", row: null })]);
    expect(issues(r).join("\n")).toMatch(/needs its reason/);
  });

  it("rejects a reason on a read that could be read", () => {
    expect(issues(withSchedule((x) => [read(x, { reason: "timeout" })])).join("\n")).toMatch(/only a could_not_read read has a reason/);
  });

  it("rejects a reason the reader does not have", () => {
    const r = withSchedule((x) => [read(x, { outcome: "could_not_read", row: null, reason: "bad_luck" })]);
    expect(issues(r).length).toBeGreaterThan(0);
  });

  it("rejects a forToolCallId that names no tool call", () => {
    expect(issues(withSchedule((x) => [read(x, { forToolCallId: "nope" })])).join("\n")).toMatch(/forToolCallId/);
  });

  it("rejects a schedule_read that is not after every other evidence item", () => {
    const r = withSchedule((x) => [read(x)]);
    const items = r.evidence.items as Loose[];
    const moved = items.pop()!;
    items.splice(items.length - 1, 0, moved); // one place too early: before the last turn
    items.forEach((it, i) => (it.seq = i + 1));
    expect(issues(r).join("\n")).toMatch(/comes after every other evidence item/);
  });

  it("rejects an unknown source and an unknown outcome", () => {
    expect(issues(withSchedule((x) => [read(x, { source: "ehr" })])).length).toBeGreaterThan(0);
    expect(issues(withSchedule((x) => [read(x, { outcome: "missing", row: null })])).length).toBeGreaterThan(0);
  });

  it("rejects a free-text note on the row", () => {
    expect(issues(withSchedule((x) => [read(x, { row: { ...ROW, note: "called about her knee" } })])).length).toBeGreaterThan(0);
  });

  it("rejects a start that is not wall time", () => {
    const r = withSchedule((x) => [read(x, { row: { ...ROW, startLocal: "2026-12-14T09:30:00-08:00" } })]);
    expect(issues(r).length).toBeGreaterThan(0);
  });
});

describe("the practice_schedule pack", () => {
  it("is accepted with its contract", () => {
    expect(issues(withSchedule())).toEqual([]);
  });

  it("rejects an unknown pack, and `schedule`, which is not the pack's name", () => {
    for (const pack of ["schedule", "nope"]) {
      const r = clone(passedSample) as Loose;
      r.policy.packs = ["healthcare", pack];
      expect(issues(r).join("\n")).toMatch(/packs/);
    }
  });

  it("rejects practice_schedule without a booked_on_schedule contract", () => {
    const r = withSchedule();
    r.results = r.results.filter((c: Loose) => c.contract !== "booked_on_schedule");
    expect(issues(r).join("\n")).toMatch(/booked_on_schedule/);
  });

  it("rejects a booked_on_schedule contract when the pack is not set", () => {
    const r = withSchedule();
    r.policy.packs = ["healthcare"];
    expect(issues(r).join("\n")).toMatch(/results must hold exactly/);
  });

  it("accepts the optional policy fields and the report's schedule summary", () => {
    const r = withSchedule();
    r.policy.schedule = { source: "opendental", practiceTz: "America/Los_Angeles", settleMs: 60_000, activeStatuses: ["Scheduled"] };
    const tool = Object.values(r.policy.tools)[0] as Loose;
    tool.recordId = "result.appointmentId";
    tool.recordPatient = "result.patientId";
    tool.hold = false;
    r.schedule = { asOfMs: 1_765_000_200_000, settleMs: 60_000, source: "opendental" };
    expect(issues(r)).toEqual([]);
  });

  it("rejects a practice time zone that is not an IANA zone", () => {
    const r = withSchedule();
    r.policy.schedule = { source: "opendental", practiceTz: "+05:00", settleMs: 0 };
    expect(issues(r).join("\n")).toMatch(/practiceTz/);
  });

  it("adds the eight schedule gap codes", () => {
    for (const code of ["no_record_id", "schedule_not_read", "schedule_pending", "schedule_read_failed", "schedule_zone_doubt", "changed_after_call", "patient_uncertain", "old_record_id"]) {
      expect(GAP_CODES).toContain(code);
    }
  });

  it("does not let a schedule gap make another contract's finding unverified", () => {
    const r = clone(failedSample) as Loose;
    const finding = r.results.flatMap((c: Loose) => c.findings).find((f: Loose) => f.result === "violated");
    r.evidence.gaps.push({ code: "schedule_not_read", detail: "x", seqs: [...finding.said, ...finding.did].slice(0, 1) });
    expect(issues(r).join("\n")).not.toMatch(/a gap touches this finding/);
  });
});

describe("a report with no schedule", () => {
  it("serializes with no schedule key after a parse round trip", () => {
    for (const r of SAMPLE_REPORTS) {
      const parsed = CallReportSchema.parse(JSON.parse(JSON.stringify(r)));
      expect("schedule" in parsed).toBe(false);
      expect(parsed).toEqual(r);
    }
  });

  it("still parses every engine baseline report to the same value", () => {
    const dir = path.join(__dirname, "..", "..", "eval", "engine", "baseline");
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const stored = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      const parsed = CallReportSchema.safeParse(stored);
      expect(parsed.success, f).toBe(true);
      if (parsed.success) {
        expect(parsed.data as CallReport, f).toEqual(stored);
        expect("schedule" in parsed.data, f).toBe(false);
      }
    }
  });
});
