// @vitest-environment node
// The schedule_read evidence item, the practice_schedule pack and the schedule fields of the policy and the report
// (OVE-112). Every addition is optional, so reports stored before it still parse and serialize unchanged.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CallReportSchema, GAP_CODES, SCHEDULE_GAPS, type CallReport } from "./schema";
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
  createdOffsetMinutes: -480 as number | null,
  changedAtMs: 1_765_000_100_000 as number | null,
  changedOffsetMinutes: -480 as number | null,
  providerId: "3" as string | null,
  operatory: "2" as string | null,
};

/** The seq of the tool result of the booking call (book_appointment, a tool the policy marks kind book). */
const bookSeq = (r: Loose) => {
  const call = r.evidence.items.find((i: Loose) => i.kind === "tool_call" && i.name === "book_appointment");
  return r.evidence.items.find((i: Loose) => i.kind === "tool_result" && i.id === call.id).seq as number;
};
const NOT_READ = { status: "not_read" };

/** A found schedule_read for the report's first tool call; pass fields to change it. The seq is set when it is added. */
const read = (r: Loose, over: Loose = {}): Loose => ({
  kind: "schedule_read",
  seq: 0,
  source: "opendental",
  via: "by_id",
  ref: "5012",
  forSeq: bookSeq(r),
  clock: "offset_unverified",
  readAtMs: 1_765_000_200_000,
  outcome: "found",
  reason: null,
  serverTimeMs: 1_765_000_200_000,
  row: ROW,
  history: NOT_READ,
  ...over,
});

/** The passed sample with the practice_schedule pack and its contract, and the given reads appended in order. */
function withSchedule(make: (r: Loose) => Loose[] = () => []): Loose {
  const r = clone(passedSample) as Loose;
  r.policy.packs = ["healthcare", "practice_schedule"];
  r.results.push({ contract: "booked_on_schedule", result: "not_applicable", findings: [] });
  const reads = make(r);
  for (const item of reads) r.evidence.items.push({ ...item, seq: r.evidence.items.length + 1 });
  // The report says what it was judged against exactly when it holds a read.
  if (reads.length > 0) r.schedule = { asOfMs: 1_765_000_300_000, source: "opendental" };
  return r;
}

describe("schedule_read evidence", () => {
  const outcomes: [string, Loose][] = [
    ["found", {}],
    ["found, with a history that shows a delete", { history: { status: "read", deletedAtMs: 1_765_000_300_000, events: 2 } }],
    ["absent", { outcome: "absent", row: null, serverTimeMs: null, history: { status: "read", deletedAtMs: null, events: 0 } }],
    ["could_not_read", { outcome: "could_not_read", reason: "timeout", row: null, serverTimeMs: null, history: { status: "could_not_read", reason: "timeout" } }],
    ["a day_listing row", { via: "day_listing", ref: "5099", row: { ...ROW, id: "5099" } }],
    [
      "found, with no start, no times, no provider and an unknown active",
      { row: { ...ROW, active: "unknown", startLocal: null, startOffsetMinutes: null, createdAtMs: null, createdOffsetMinutes: null, changedAtMs: null, changedOffsetMinutes: null, providerId: null, operatory: null } },
    ],
  ];

  it.each(outcomes)("%s round trips", (_name, over) => {
    const r = withSchedule((x) => [read(x, over)]);
    expect(issues(r)).toEqual([]);
    expect(CallReportSchema.parse(JSON.parse(JSON.stringify(r)))).toEqual(r);
  });

  it("accepts several reads of one booking, by id and by day listing, so duplicates can be seen", () => {
    const r = withSchedule((x) => [read(x), read(x, { via: "day_listing", row: { ...ROW } }), read(x, { via: "day_listing", row: { ...ROW } })]);
    expect(issues(r)).toEqual([]);
  });

  it("rejects null history", () => {
    expect(issues(withSchedule((x) => [read(x, { history: null })])).length).toBeGreaterThan(0);
  });

  it("rejects a could_not_read history with no reason", () => {
    expect(issues(withSchedule((x) => [read(x, { history: { status: "could_not_read" } })])).length).toBeGreaterThan(0);
  });

  it("rejects absent from a day listing", () => {
    const r = withSchedule((x) => [read(x, { via: "day_listing", outcome: "absent", row: null })]);
    expect(issues(r).join("\n")).toMatch(/only a read by id can say absent/);
  });

  it("rejects a day listing that could not be read", () => {
    const r = withSchedule((x) => [read(x, { via: "day_listing", outcome: "could_not_read", reason: "timeout", row: null })]);
    expect(issues(r).join("\n")).toMatch(/found row only/);
  });

  it("rejects a by_id found read whose row id is not the ref", () => {
    expect(issues(withSchedule((x) => [read(x, { ref: "5013" })])).join("\n")).toMatch(/row id must equal the ref/);
  });

  it("allows a day_listing row whose id differs from the ref", () => {
    expect(issues(withSchedule((x) => [read(x, { via: "day_listing", ref: "5013" })]))).toEqual([]);
  });

  it("rejects readAtMs that goes back as seq goes up", () => {
    const r = withSchedule((x) => [read(x), read(x, { readAtMs: 1_765_000_100_000 })]);
    expect(issues(r).join("\n")).toMatch(/never decreases/);
  });

  it("rejects a schedule_read with no report.schedule, and a report.schedule with no read", () => {
    const a = withSchedule((x) => [read(x)]);
    delete a.schedule;
    expect(issues(a).join("\n")).toMatch(/needs schedule/);
    const b = withSchedule();
    b.schedule = { asOfMs: 1, source: "opendental" };
    expect(issues(b).join("\n")).toMatch(/has no schedule/);
  });

  it("rejects a report.schedule with the settleMs it no longer carries", () => {
    const r = withSchedule((x) => [read(x)]);
    r.schedule.settleMs = 1000;
    expect(issues(r).length).toBeGreaterThan(0);
  });

  it("rejects ids that are not short tokens", () => {
    expect(issues(withSchedule((x) => [read(x, { ref: "Jane Doe" })])).length).toBeGreaterThan(0);
    expect(issues(withSchedule((x) => [read(x, { row: { ...ROW, status: "called about her knee" } })])).length).toBeGreaterThan(0);
    expect(issues(withSchedule((x) => [read(x, { row: { ...ROW, patientRef: "a".repeat(65) } })])).length).toBeGreaterThan(0);
  });

  it("rejects the pending_insert outcome and the nexhealth source", () => {
    expect(issues(withSchedule((x) => [read(x, { outcome: "pending_insert", row: null })])).length).toBeGreaterThan(0);
    expect(issues(withSchedule((x) => [read(x, { source: "nexhealth" })])).length).toBeGreaterThan(0);
  });

  it("rejects a clock the schema does not know", () => {
    expect(issues(withSchedule((x) => [read(x, { clock: "offset_maybe" })])).length).toBeGreaterThan(0);
    expect(issues(withSchedule((x) => [read(x, { clock: "offset_verified" })]))).toEqual([]);
  });

  it("rejects a read, report.schedule and policy.schedule that name different sources", () => {
    const r = withSchedule((x) => [read(x)]);
    r.policy.schedule = { source: "opendental", practiceTz: "America/Los_Angeles", settleMs: 1000 };
    expect(issues(r)).toEqual([]);
    // Sources are one value today, so disagreement is shown by breaking one of the three.
    r.schedule.source = "csv";
    expect(issues(r).length).toBeGreaterThan(0);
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

  it("rejects a forSeq that is not a tool result", () => {
    expect(issues(withSchedule((x) => [read(x, { forSeq: 1 })])).join("\n")).toMatch(/forSeq/);
    expect(issues(withSchedule((x) => [read(x, { forSeq: 9999 })])).join("\n")).toMatch(/forSeq/);
  });

  it("rejects a forSeq whose tool is not a book or hold tool", () => {
    // The first tool result is check_availability, a lookup.
    const r = withSchedule((x) => [read(x, { forSeq: x.evidence.items.find((i: Loose) => i.kind === "tool_result").seq })]);
    expect(issues(r).join("\n")).toMatch(/book or hold/);
  });

  it("accepts a forSeq whose tool is marked hold", () => {
    const r = withSchedule((x) => [read(x, { forSeq: x.evidence.items.find((i: Loose) => i.kind === "tool_result").seq })]);
    r.policy.tools.check_availability.hold = true;
    expect(issues(r)).toEqual([]);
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
    expect(issues(r)).toEqual([]);
  });

  it("rejects a practice time zone that is not an IANA zone", () => {
    const r = withSchedule();
    r.policy.schedule = { source: "opendental", practiceTz: "+05:00", settleMs: 1000 };
    expect(issues(r).join("\n")).toMatch(/practiceTz/);
  });

  it("adds the eight first schedule gap codes", () => {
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

describe("the provider list on report.schedule", () => {
  const LIST = { v: 1, status: "read", list: [{ id: "3", names: ["Dr. Nair", "Priya Nair"] }, { id: "1", names: ["Dr. Osei"] }] };
  const withProviders = (providers: unknown): Loose => {
    const r = withSchedule((x) => [read(x)]);
    r.schedule.providers = providers;
    return r;
  };

  it.each([
    ["a list that was read", LIST],
    ["an empty list that was read", { v: 1, status: "read", list: [] }],
    ["a list that was not asked for", { v: 1, status: "not_read" }],
    ["a list that could not be read", { v: 1, status: "could_not_read", reason: "timeout" }],
  ])("accepts %s and round trips it", (_name, providers) => {
    const r = withProviders(providers);
    expect(issues(r)).toEqual([]);
    expect(CallReportSchema.parse(JSON.parse(JSON.stringify(r)))).toEqual(r);
  });

  it("is optional: a schedule with no providers key still parses and has none", () => {
    const r = withSchedule((x) => [read(x)]);
    expect(issues(r)).toEqual([]);
    expect("providers" in CallReportSchema.parse(r).schedule!).toBe(false);
  });

  it("rejects a version it does not know, an unknown status, a missing reason and extra keys", () => {
    expect(issues(withProviders({ ...LIST, v: 2 })).length).toBeGreaterThan(0);
    expect(issues(withProviders({ v: 1, status: "maybe" })).length).toBeGreaterThan(0);
    expect(issues(withProviders({ v: 1, status: "could_not_read" })).length).toBeGreaterThan(0);
    expect(issues(withProviders({ ...LIST, extra: 1 })).length).toBeGreaterThan(0);
    expect(issues(withProviders({ v: 1, status: "read", list: [{ id: "3", names: ["Dr. Nair"], phone: "x" }] })).length).toBeGreaterThan(0);
  });

  it("rejects an id that is not a short token, a blank name and a repeated id", () => {
    expect(issues(withProviders({ v: 1, status: "read", list: [{ id: "has space", names: ["Dr. Nair"] }] })).length).toBeGreaterThan(0);
    expect(issues(withProviders({ v: 1, status: "read", list: [{ id: "3", names: [" "] }] })).length).toBeGreaterThan(0);
    expect(issues(withProviders({ v: 1, status: "read", list: [{ id: "3", names: ["Dr. A"] }, { id: "3", names: ["Dr. B"] }] })).join("\n")).toMatch(/repeats/);
  });

  it("adds the schedule_provider_unknown gap code, as a schedule gap", () => {
    expect(GAP_CODES).toContain("schedule_provider_unknown");
    expect(SCHEDULE_GAPS).toContain("schedule_provider_unknown");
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
        // A schedule case's baseline (OVE-115) may hold the schedule block, and it must come back as it was stored. Every older file has none. The edits of the real Open Dental call (mut-real-od-) carry its schedule evidence too.
        expect("schedule" in parsed.data, f).toBe("schedule" in stored);
        if (!f.startsWith("schedule-") && !f.startsWith("real-od-") && !f.startsWith("mut-real-od-")) expect("schedule" in parsed.data, f).toBe(false);
      }
    }
  });
});
