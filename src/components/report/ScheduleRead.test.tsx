// A report with a schedule read (OVE-113): the timeline shows it as a line instead of crashing, the lanes name it, and
// a schedule gap never changes how another rule is shown.
import { describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { CallReportSchema, type CallReport, type Gap, type Item } from "@/report/schema";
import { passedSample } from "@/report/samples";
import { CallTimeline } from "./CallTimeline";
import { ContractSection } from "./ContractSection";
import { isScheduleGap } from "./absence";
import { describeActions } from "./describe";
import { timelineRows } from "./rows";

type Read = Extract<Item, { kind: "schedule_read" }>;

const ROW = {
  id: "5012",
  patientRef: "77",
  status: "Scheduled",
  active: true as const,
  startLocal: "2026-12-14 09:30:00",
  startOffsetMinutes: -480,
  createdAtMs: 1_765_000_000_000,
  createdOffsetMinutes: -480,
  changedAtMs: 1_765_000_100_000,
  changedOffsetMinutes: -480,
  providerId: null,
  operatory: null,
};

/** The passed sample with the practice-schedule pack and one schedule read after its last item. */
function withRead(over: Partial<Read> = {}): CallReport {
  const r = structuredClone(passedSample);
  const call = r.evidence.items.find((i) => i.kind === "tool_call" && i.name === "book_appointment")!;
  const result = r.evidence.items.find((i) => i.kind === "tool_result" && call.kind === "tool_call" && i.id === call.id)!;
  const read: Read = {
    kind: "schedule_read",
    seq: r.evidence.items.length + 1,
    source: "opendental",
    via: "by_id",
    ref: "5012",
    forSeq: result.seq,
    clock: "offset_unverified",
    readAtMs: Date.UTC(2026, 11, 10, 14, 3, 0),
    outcome: "found",
    reason: null,
    serverTimeMs: null,
    row: ROW,
    history: { status: "not_read" },
    ...over,
  };
  r.evidence.items.push(read);
  r.policy.packs = ["healthcare", "practice_schedule"];
  r.policy.tools.book_appointment = { ...r.policy.tools.book_appointment, kind: "book" };
  r.results.push({ contract: "booked_on_schedule", result: "not_applicable", findings: [] });
  r.schedule = { asOfMs: Date.UTC(2026, 11, 10, 15, 0, 0), source: "opendental" };
  return r;
}

const lineFor = (r: CallReport, tz?: string) => describeActions(r.evidence, [r.evidence.items.at(-1)!.seq], tz)[0].line;

describe("a report with a schedule read", () => {
  it("is a valid report, so the screen has a real case to show", () => {
    expect(CallReportSchema.safeParse(withRead()).success).toBe(true);
  });

  it("shows the read in the practice zone, without naming the zone again, when it is given", () => {
    expect(lineFor(withRead(), "America/Los_Angeles")).toBe("Read the schedule for record 5012: found, at Dec 10, 2026, 6:03 AM");
  });

  it("gets a line from describeActions that says what was read, what came back and when", () => {
    expect(lineFor(withRead())).toBe("Read the schedule for record 5012: found, at Dec 10, 2026, 2:03 PM UTC");
    expect(lineFor(withRead({ outcome: "absent", row: null, history: { status: "read", deletedAtMs: null, events: 0 } }))).toBe("Read the schedule for record 5012: not found, at Dec 10, 2026, 2:03 PM UTC");
    expect(lineFor(withRead({ outcome: "could_not_read", reason: "timeout", row: null }))).toBe("Read the schedule for record 5012: could not read, at Dec 10, 2026, 2:03 PM UTC");
    expect(lineFor(withRead({ via: "day_listing" }))).toMatch(/^Read the schedule's day listing for record 5012: found/);
  });

  it("is an action row on the timeline, with a line and its raw detail", () => {
    const report = withRead();
    const rows = timelineRows(report.evidence);
    const last = rows.at(-1)!;
    expect(last.kind).toBe("action");
    if (last.kind === "action") {
      expect(last.entry.line).toMatch(/^Read the schedule for record 5012: found/);
      expect(last.entry.backend).toBe(false);
      expect((last.entry.raw as { ref: string }).ref).toBe("5012");
    }
    expect(last.seqs).toEqual([report.evidence.items.at(-1)!.seq]);
  });

  it("renders in the timeline without crashing, with its own anchor", () => {
    const report = withRead();
    render(<CallTimeline report={report} />);
    const seq = report.evidence.items.at(-1)!.seq;
    expect(document.getElementById(`item-${seq}`)).not.toBeNull();
    expect(screen.getByText(/Read the schedule for record 5012: found/)).toBeInTheDocument();
    cleanup();
  });

  it("never carries the row's note: the line holds nothing but the id, the outcome and the time", () => {
    expect(lineFor(withRead())).not.toMatch(/note|knee/i);
  });
});

describe("schedule gaps and the other rules", () => {
  const gap = (code: Gap["code"], seqs: number[] = []): Gap => ({ code, detail: "d", seqs });

  it("isScheduleGap is true for the nine schedule codes and no other", () => {
    for (const code of ["no_record_id", "schedule_not_read", "schedule_pending", "schedule_read_failed", "schedule_zone_doubt", "changed_after_call", "patient_uncertain", "old_record_id", "schedule_provider_unknown"]) {
      expect(isScheduleGap(code), code).toBe(true);
    }
    for (const code of ["missing_tool_transcript", "unknown_success", "unresolved_committed_detail"]) expect(isScheduleGap(code), code).toBe(false);
  });

  it("an unverified rule is not pointed at the gaps list because of a schedule gap alone", () => {
    const report = structuredClone(passedSample);
    report.evidence.gaps = [gap("schedule_not_read", [1])];
    const contract = { contract: "promise_backed" as const, result: "unverified" as const, findings: [] };
    render(<ContractSection contract={contract} evidence={report.evidence} detections={[]} />);
    expect(screen.queryByText(/see/i, { selector: "a[href='#gaps']" })).toBeNull();
    cleanup();
    // The practice-schedule rule is: its gaps are its own.
    render(<ContractSection contract={{ ...contract, contract: "booked_on_schedule" }} evidence={report.evidence} detections={[]} />);
    expect(document.querySelector("a[href='#gaps']")).not.toBeNull();
    cleanup();
    // And a real evidence gap still points every rule at the list.
    report.evidence.gaps = [gap("unknown_success", [1])];
    render(<ContractSection contract={contract} evidence={report.evidence} detections={[]} />);
    expect(document.querySelector("a[href='#gaps']")).not.toBeNull();
  });
});
