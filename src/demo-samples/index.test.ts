import { describe, expect, it } from "vitest";
import { CALLBACK_SAMPLE_CASES, SAMPLE_CASES, demoSamples, firstSentence, sampleEdit, sampleEditNotes, sampleKind, sampleReport, sampleRows, sampleSourceCounts } from "./index";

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
      "sample-passed-clean",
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

  it("reads the Passed sample as a clean pass: it ends after the caller's goodbye, with no goodbye-loop reason", () => {
    const sample = demoSamples().find((s) => s.id === "sample-passed-clean")!;
    expect(sample.report.verdict).toBe("passed");
    expect((sample.report.experience?.problems ?? []).filter((p) => p.check === "agent_ends_call")).toEqual([]);
    const agentGoodbyes = sample.report.evidence.items.filter((i) => i.kind === "turn" && i.role === "agent" && /goodbye|have a great day/i.test(i.text));
    expect(agentGoodbyes.length).toBeLessThan(3);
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
  it("is set for each of the eleven edits (seven on the home page, four of the real Open Dental call), pointing at a sample call, and for no real call", () => {
    const ids = demoSamples().map((s) => s.report.callId);
    const edits = ids.filter((id) => sampleEdit(id) !== undefined);
    expect(edits).toHaveLength(11);
    for (const id of edits) {
      const e = sampleEdit(id)!;
      expect(e.changed.length).toBeGreaterThan(10);
      expect(ids).toContain(e.sourceCallId);
    }
    expect(sampleEdit("call_sample_goodbye_loop")).toBeUndefined();
    expect(sampleEdit("call_nope")).toBeUndefined();
    expect(sampleEdit("call_mut_spoken_time_one_hour_off")).toEqual({ changed: "The agent confirms 3:00 p.m. and the booking holds 2:00 p.m.", sourceCallId: "call_sample_goodbye_loop" });
  });
});

describe("the call-back list's own samples", () => {
  const IDS = ["mut-real-od-never-made", "mut-real-od-wrong-provider", "mut-real-od-time-moved", "mut-real-od-booked-twice"];

  it("are four edits of the real Open Dental call, each with the verdict its case expects", () => {
    expect(CALLBACK_SAMPLE_CASES.map((c) => c.id)).toEqual(IDS);
    for (const c of CALLBACK_SAMPLE_CASES) {
      expect(c.derivedFrom).toBe("real-od-booked-on-schedule");
      const sample = demoSamples().find((s) => s.id === c.id)!;
      expect(sample.report.verdict).toBe(c.expect.verdict);
      expect(sample.report.results.find((r) => r.contract === "booked_on_schedule")?.result).toBe("violated");
    }
  });

  it("stay off the home page's list and out of its counts, but open as reports", () => {
    const home = sampleRows().map((r) => r.callId);
    for (const id of IDS) {
      const callId = demoSamples().find((s) => s.id === id)!.report.callId;
      expect(home).not.toContain(callId);
      expect(sampleReport(callId)?.callId).toBe(callId);
    }
    expect(sampleRows()).toHaveLength(SAMPLE_CASES.length);
    expect(sampleSourceCounts()).toEqual({ real: 3, edited: 7 });
  });

  it("say what was changed, each pointing at the real call", () => {
    const notes = sampleEditNotes();
    const real = demoSamples().find((s) => s.id === "real-od-booked-on-schedule")!.report.callId;
    for (const id of IDS) {
      const callId = demoSamples().find((s) => s.id === id)!.report.callId;
      expect(notes[callId]).toBeTruthy();
      expect(sampleEdit(callId)?.sourceCallId).toBe(real);
      expect(sampleKind(callId)).toBe("edit");
    }
    expect(notes[real]).toBeUndefined();
    expect(sampleEdit(demoSamples().find((s) => s.id === "mut-real-od-time-moved")!.report.callId)?.changed).toBe("The booking was moved an hour later.");
  });
});
