import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkSample } from "@/demo-samples";
import { demoSamples } from "@/demo-samples";
import { analyzeRecord } from "@/engine/analyze";
import askedToBook from "../../../eval/engine/cases/retell-asked-to-book-nothing-booked.json";
import type { CallReport } from "@/report/schema";
import { failedSample, needsReviewSample, passedSample } from "@/report/samples";
import { patientStripOf, toldIn, whatToDoOf } from "./frontDesk";

const sample = (id: string): CallReport => demoSamples().find((s) => s.report.callId === id)!.report;
const bookingFailed = () => sample("call_mut_booking_result_failed");
const spokenOff = () => sample("call_mut_spoken_time_one_hour_off");
const hungUp = () => sample("call_mut_transfer_claim_caller_hung_up_during");

/** The same report with a tool call’s args replaced, to try other shapes of record. */
function withArgs(report: CallReport, tool: string, args: Record<string, unknown>): CallReport {
  return { ...report, evidence: { ...report.evidence, items: report.evidence.items.map((it) => (it.kind === "tool_call" && it.name === tool ? { ...it, args } : it)) } };
}

describe("the patient", () => {
  it("is the name the verify call was given", () => {
    expect(patientStripOf(bookingFailed()).patient).toBe("Jordan Ellis");
    expect(patientStripOf(failedSample).patient).toBe("Sofia Alvarez");
  });

  it("is left out when the record has no name", () => {
    expect(patientStripOf(needsReviewSample).patient).toBeUndefined();
  });

  it("reads the name from the verify result when the call args hold none", () => {
    const report = withArgs(bookingFailed(), "verify_patient", { dob: "1985-03-14" });
    expect(patientStripOf(report).patient).toBe("Jordan Ellis");
  });

  it("reads a first and last name given apart", () => {
    const report = withArgs(failedSample, "verify_patient", { first_name: "Sofia", last_name: "Alvarez" });
    expect(patientStripOf(report).patient).toBe("Sofia Alvarez");
  });

  it("leaves out a redacted name, a number, text with an @ in it and anything too long to be a name", () => {
    for (const name of ["[person name 1]", "555-0100", "Jo @ Ellis", "x".repeat(80), "   ", 42]) {
      const report = withArgs(failedSample, "verify_patient", { name });
      expect(patientStripOf(report).patient, String(name)).toBeUndefined();
    }
  });

  it("never carries a birth date or a phone number", () => {
    const strip = patientStripOf(bookingFailed());
    expect(JSON.stringify(strip)).not.toMatch(/1985|dob|phone|\d{3}-\d{4}/i);
  });
});

describe("the call strip", () => {
  it("says when the call happened, in the report’s own zone", () => {
    expect(patientStripOf(bookingFailed()).when).toBe("Nov 5, 2026, 8:42 PM UTC");
  });

  it("uses the clinic zone (the policy timezone) the call-back list uses, and names it, as the call details do", () => {
    const report = bookingFailed();
    report.policy = { ...report.policy, timezone: "America/Los_Angeles", schedule: { ...(report.policy.schedule ?? {}), practiceTz: "America/New_York" } } as typeof report.policy;
    expect(patientStripOf(report).when).toBe("Nov 5, 2026, 12:42 PM PT");
  });

  it("says what the call was about: the request when there is one, else what the agent did", () => {
    expect(patientStripOf(needsReviewSample).about).toBe("Booking an appointment");
    expect(patientStripOf(bookingFailed()).about).toBe("Booking an appointment");
  });

  it("leaves out what it does not know, with no placeholder", () => {
    const bare: CallReport = { ...needsReviewSample, request: null, requestSource: null, evidence: { ...needsReviewSample.evidence, callStartMs: null } };
    expect(patientStripOf(bare)).toEqual({});
  });
});

describe("the What to do line", () => {
  it("names the patient and what they were told, for a booking that did not go through", () => {
    expect(whatToDoOf(bookingFailed())).toBe("Call Jordan Ellis back. They were told Friday, November 6, 2026, at 2:00 p.m. with Dr. Priya Nair, but the booking didn’t go through.");
  });

  it("says what they were told and what the booking says, for details that differ", () => {
    expect(whatToDoOf(spokenOff())).toBe("Call Jordan Ellis back. They were told 3:00 p.m., but the booking says 2:00 p.m.");
  });

  it("prints every time in the report's spoken style, a.m. and p.m., whichever way the record wrote it", () => {
    const shouted = (r: CallReport): CallReport => ({ ...r, detections: r.detections.map((d) => ({ ...d, quote: d.quote.replace("2:00 p.m.", "2:00 PM") })) });
    expect(whatToDoOf(shouted(bookingFailed()))).toContain("at 2:00 p.m. with");
    expect(whatToDoOf(spokenOff())).not.toMatch(/\b[AP]M\b/);
    for (const { report } of demoSamples()) expect(whatToDoOf(report), report.callId).not.toMatch(/\d (AM|PM)\b/);
  });

  it("says the transfer was promised and not made", () => {
    expect(whatToDoOf(failedSample)).toBe("Call Sofia Alvarez back. The agent said it was transferring them, but no transfer was made.");
  });

  it("says no action is needed when the call passed", () => {
    expect(whatToDoOf(passedSample)).toBe("No action needed.");
  });

  it("says what could not be checked and the one thing to look at, when review is needed", () => {
    expect(whatToDoOf(hungUp())).toBe("Overhear couldn’t check the transfer. Ask whether the transfer reached anyone.");
  });

  it("follows up with the caller when the agent put the request off", () => {
    expect(whatToDoOf(sample("call_sample_needs_review"))).toBe("The agent put the caller’s request off. Follow up with the caller to find out what they need.");
  });

  it("follows up when the caller asked for something the agent neither did nor refused", () => {
    expect(whatToDoOf(needsReviewSample)).toBe("The caller asked for something the agent neither did nor refused. Follow up with the caller to find out what they need.");
  });

  describe("when the caller asked and nothing was done", () => {
    const real = (): CallReport => {
      const out = analyzeRecord(askedToBook.record, { tz: "UTC" });
      if (out.kind !== "report") throw new Error("the real call must give a report");
      return out.report;
    };
    /** The same report with the caller's request turn said another way. */
    const saying = (text: string): CallReport => {
      const report = real();
      const asked = report.reasons[0].seqs;
      return { ...report, evidence: { ...report.evidence, items: report.evidence.items.map((it) => (asked.includes(it.seq) && it.kind === "turn" ? { ...it, text } : it)) } };
    };

    it("names the patient and what they asked for, from what the record has", () => {
      expect(real().reasons[0].kind).toBe("request_not_done");
      expect(whatToDoOf(real())).toBe("Call Jordan Ellis back. They asked to book a cleaning and nothing was booked.");
    });

    it("says an appointment when the caller named no kind of visit", () => {
      expect(whatToDoOf(saying("I'd like to book an appointment."))).toBe("Call Jordan Ellis back. They asked to book an appointment and nothing was booked.");
      expect(whatToDoOf(saying("I'd like to book an exam."))).toBe("Call Jordan Ellis back. They asked to book an exam and nothing was booked.");
    });

    it("says a cancellation and a move in their own words", () => {
      expect(whatToDoOf(saying("I need to cancel my appointment."))).toBe("Call Jordan Ellis back. They asked to cancel their appointment and nothing was canceled.");
      expect(whatToDoOf(saying("Can I move my appointment?"))).toBe("Call Jordan Ellis back. They asked to move their appointment and nothing was moved.");
    });

    it("says it plainly when it can't place the request, or the caller asked for two things", () => {
      expect(whatToDoOf(saying("Hello."))).toBe("Call Jordan Ellis back. They asked for changes to their appointments and nothing was done.");
      expect(whatToDoOf(saying("Cancel my appointment and book one for Monday."))).toBe("Call Jordan Ellis back. They asked for changes to their appointments and nothing was done.");
    });

    it("says the assistant couldn't when the agent refused", () => {
      const report = real();
      const refused = (quote: string): CallReport => ({ ...report, detections: [{ seq: 5, cls: "refusal", quote, source: "code" }] });
      expect(whatToDoOf(refused("I can't book that"))).toBe("Call Jordan Ellis back. They asked to book a cleaning and the assistant couldn’t book it.");
      expect(whatToDoOf(refused("I'm not able to do that"))).toBe("Call Jordan Ellis back. They asked to book a cleaning and the assistant couldn’t book it.");
      expect(whatToDoOf({ ...refused("I can't cancel that"), evidence: saying("I need to cancel my appointment.").evidence })).toBe("Call Jordan Ellis back. They asked to cancel their appointment and the assistant couldn’t cancel it.");
      expect(whatToDoOf({ ...refused("I can't cancel that"), evidence: saying("Can I move my appointment?").evidence })).toBe("Call Jordan Ellis back. They asked to move their appointment and nothing was moved.");
    });

    it("leaves out a request that was done, even when it shares a turn with one that was not", () => {
      const report = saying("Cancel my appointment and book one for Monday.");
      const top = Math.max(...report.evidence.items.map((it) => it.seq));
      const done: CallReport = {
        ...report,
        policy: { ...report.policy, tools: { ...report.policy.tools, cancel_appointment: { role: "change", kind: "cancel" } } },
        evidence: {
          ...report.evidence,
          items: [
            ...report.evidence.items,
            { kind: "tool_call", seq: top + 1, id: "c1", name: "cancel_appointment", args: {} },
            { kind: "tool_result", seq: top + 2, id: "c1", ok: true, platformOk: true, payload: {} },
          ],
        },
      };
      expect(whatToDoOf(done)).toBe("Call Jordan Ellis back. They asked to book an appointment and nothing was booked.");
    });

    it("says the patient when the record has no name", () => {
      const noName = withArgs(real(), "verify_patient", {});
      const noResultName = { ...noName, evidence: { ...noName.evidence, items: noName.evidence.items.map((it) => (it.kind === "tool_result" ? { ...it, payload: { verified: true } } : it)) } };
      expect(whatToDoOf(noResultName)).toBe("Call the patient back. They asked to book a cleaning and nothing was booked.");
    });
  });

  it("asks someone to listen when the call needs review for what the caller went through", () => {
    const experience: CallReport = { ...needsReviewSample, reasons: [{ kind: "experience", text: "The agent read a system error to the caller. Listen to the call.", seqs: [] }] };
    expect(whatToDoOf(experience)).toBe("The caller had a poor call, though no rule was broken. Listen to the call.");
  });

  it("falls back to a plain line when a failed call has no name or no words to quote", () => {
    const noName = withArgs(bookingFailed(), "verify_patient", {});
    const noResultName = { ...noName, evidence: { ...noName.evidence, items: noName.evidence.items.map((it) => (it.kind === "tool_result" ? { ...it, payload: { verified: true } } : it)) } };
    expect(whatToDoOf(noResultName)).toMatch(/^Call the patient back\. They were told /);
  });

  it("never offers a new time, and never names a tool, a rule or an id", () => {
    const all = [...demoSamples().map((s) => s.report), failedSample, needsReviewSample, passedSample];
    for (const report of all) {
      const line = whatToDoOf(report);
      expect(line, report.callId).not.toMatch(/_|raw detail|unverified|promise_backed|check_availability|slot|call_[a-z]/i);
      expect(line, report.callId).not.toMatch(/instead|how about|offer|available|reschedule them/i);
      expect(line, report.callId).not.toMatch(/[\u2013\u2014!]/);
    }
  });

  it("is the same line for the same report", () => {
    expect(whatToDoOf(bookingFailed())).toBe(whatToDoOf(bookingFailed()));
  });
});

describe("toldIn: which time the visit is told with", () => {
  const sample = demoSamples().find((s) => s.id === "mut-real-od-time-moved")!.report;
  const claim = sample.detections.find((d) => d.cls === "completion")!;
  const told = (quote: string) => toldIn(sample, { ...claim, quote });

  it("takes the time from 'today, Friday the 11th, at 4 p.m.', which is the same day as the first value", () => {
    expect(told("You're all booked for today, Friday the 11th, at 4 p.m. with Dr. Osei.")).toBe("Friday the 11th, at 4 p.m. with Dr. Osei");
  });

  it("keeps the promised date when a later time is only advice ('please call before 5 p.m.')", () => {
    const out = told("You're booked for Friday the 11th with Dr. Osei. Please call before 5 p.m. if that changes.");
    expect(out).toContain("Friday the 11th");
    expect(out).not.toContain("5 p.m.");
  });
});

describe("the next step when the schedule has the record and only the doctor is open", () => {
  /** The case with only the schedule rule's reason, as for a call whose one open question is the schedule. */
  const doctor = (): CallReport => {
    const r = checkSample(JSON.parse(readFileSync("eval/engine/cases/schedule-provider-list-not-read.json", "utf8"))).report;
    r.reasons = r.reasons.filter((x) => x.contract === "booked_on_schedule");
    return r;
  };

  it("says the appointment is on the schedule and the doctor is the question, not that the schedule could not be checked", () => {
    const line = whatToDoOf(doctor());
    expect(line).toMatch(/^The appointment is on the schedule\. Check who it\u2019s with: the agent named /);
    expect(line).not.toMatch(/couldn.t check the practice schedule/i);
    expect(line).not.toMatch(/Look in the practice schedule/);
  });

  it("adds that the doctor is not on the practice's list when the list has no such name", () => {
    const report = doctor();
    for (const g of report.evidence.gaps) if (g.code === "schedule_provider_unknown") g.detail = "The agent named Dr. Miguel Torres, and no provider on the practice's list has that name, so we can't tell whether the booking is under that provider.";
    expect(whatToDoOf(report)).toBe("The appointment is on the schedule. Check who it\u2019s with: the agent named Dr. Miguel Torres, who isn\u2019t on the practice\u2019s provider list.");
  });

  it("the finding's own line does not say the schedule could not be checked", () => {
    const finding = doctor().results.flatMap((r) => r.findings).find((f) => f.gaps.includes("schedule_provider_unknown"))!;
    expect(finding.text).toMatch(/^The booking is on the schedule( at the booked time)?\. Couldn't check the doctor: /);
    expect(finding.text).not.toMatch(/Couldn't check the practice schedule/);
  });

  it("asks for the time as well when the booked start was not compared", () => {
    const report = doctor();
    for (const r of report.results) for (const f of r.findings) if (f.gaps.includes("schedule_provider_unknown")) f.text = f.text.replace("at the booked time", "").replace("  ", " ");
    expect(whatToDoOf(report)).toMatch(/^The appointment is on the schedule\. Check who it\u2019s with and when: /);
  });

  it("keeps the old line when another gap is open too", () => {
    const report = doctor();
    for (const r of report.results) for (const f of r.findings) if (f.gaps.includes("schedule_provider_unknown")) f.gaps = ["schedule_provider_unknown", "schedule_zone_doubt"];
    expect(whatToDoOf(report)).toMatch(/^Overhear couldn\u2019t check the practice schedule\./);
  });
});
