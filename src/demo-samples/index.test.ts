import { describe, expect, it } from "vitest";
import { SAMPLE_CASES, demoSamples, firstSentence, sampleEdit, sampleReport, sampleRows } from "./index";

describe("the demo samples", () => {
  it("lists the ten cases in order", () => {
    expect(SAMPLE_CASES.map((c) => c.id)).toEqual([
      "sample-failed",
      "mut-booking-result-failed",
      "mut-spoken-time-one-hour-off",
      "mut-transfer-claim-caller-kept-asking-then-left",
      "sample-needs-review",
      "mut-transfer-claim-caller-hung-up-during",
      "real-od-booked-on-schedule",
      "sample-passed",
      "mut-transfer-added-and-worked",
      "mut-short-empty-call",
    ]);
  });

  it.each(SAMPLE_CASES.map((c) => [c.id, c] as const))("%s has the verdict its case expects", (id, c) => {
    const sample = demoSamples().find((s) => s.id === id);
    expect(sample?.report.verdict).toBe(c.expect.verdict);
    expect(sample?.row.verdict).toBe(c.expect.verdict);
  });

  it("reads the real Open Dental booking against its schedule read, so it is Passed with the schedule check", () => {
    const sample = demoSamples().find((s) => s.id === "real-od-booked-on-schedule")!;
    expect(sample.report.verdict).toBe("passed");
    expect(sample.report.results.find((r) => r.contract === "booked_on_schedule")?.result).toBe("passed");
    expect(sample.report.evidence.items.some((i) => i.kind === "schedule_read" && i.ref === "69" && i.outcome === "found")).toBe(true);
  });

  it("is checked once and kept", () => {
    expect(demoSamples()).toBe(demoSamples());
  });

  it("has a row and a report for every sample, under the same call id", () => {
    for (const row of sampleRows()) expect(sampleReport(row.callId)?.callId).toBe(row.callId);
    expect(sampleReport("call_nope")).toBeUndefined();
  });
});

describe("firstSentence", () => {
  it("stops at a period followed by a capital letter and keeps the text as written", () => {
    expect(firstSentence("The agent confirms 3:00 p.m. and the booking holds 2:00 p.m.")).toBe("The agent confirms 3:00 p.m. and the booking holds 2:00 p.m.");
    expect(firstSentence("One thing changed. A second sentence.")).toBe("One thing changed.");
    // A question inside a quote doesn't end the sentence.
    expect(firstSentence('The caller says "Hello?" at 156 s and "Hello? Anyone there?" at 178 s, then hangs up. They waited.')).toBe(
      'The caller says "Hello?" at 156 s and "Hello? Anyone there?" at 178 s, then hangs up.',
    );
  });
});

describe("sampleEdit", () => {
  it("is set for each of the six edits, pointing at a sample call, and for no real call", () => {
    const ids = demoSamples().map((s) => s.report.callId);
    const edits = ids.filter((id) => sampleEdit(id) !== undefined);
    expect(edits).toHaveLength(6);
    for (const id of edits) {
      const e = sampleEdit(id)!;
      expect(e.changed.length).toBeGreaterThan(10);
      expect(ids).toContain(e.sourceCallId);
    }
    expect(sampleEdit("call_sample_passed")).toBeUndefined();
    expect(sampleEdit("call_nope")).toBeUndefined();
    expect(sampleEdit("call_mut_spoken_time_one_hour_off")).toEqual({ changed: "The agent confirms 3:00 p.m. and the booking holds 2:00 p.m.", sourceCallId: "call_sample_passed" });
  });
});
