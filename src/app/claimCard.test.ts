import { describe, expect, it } from "vitest";
import { demoSamples } from "@/demo-samples";
import { claimView, decisiveDid, firstBrokenFinding, firstSpokenFinding } from "./claimCard";
import { exampleCards } from "./exampleCardData";

const report = (id: string) => demoSamples().find((s) => s.report.callId === id)!.report;

describe("the Did line on an example card says the decisive fact", () => {
  it("a: a field differs, so it gives the committed value", () => {
    const r = report("call_mut_spoken_time_one_hour_off");
    const picked = firstBrokenFinding(r)!;
    const differs = picked.finding.fields.filter((f) => f.status === "differs");
    expect(differs.map((f) => f.field)).toEqual(["time"]);
    expect(decisiveDid(r.evidence, picked.finding, r.policy)).toBe(`Booked ${differs[0].committed}.`);
    expect(decisiveDid(r.evidence, picked.finding, r.policy)).toBe("Booked 2:00 PM.");
    // The verb follows the kind of change the policy names, and says only "Saved" when it names none.
    const tools = Object.fromEntries(Object.entries(r.policy.tools).map(([n, t]) => [n, t.role === "change" ? { ...t, kind: "cancel" as const } : t]));
    expect(decisiveDid(r.evidence, picked.finding, { ...r.policy, tools })).toBe("Cancelled 2:00 PM.");
    expect(decisiveDid(r.evidence, picked.finding)).toBe("Saved 2:00 PM.");
    // The spoken 3:00 p.m. sits inside the highlighted claim.
    const view = claimView(r, picked, { decisive: true })!;
    expect(view.quote).toContain(differs[0].values[0]);
  });

  it("a: several differing fields are joined naturally", () => {
    const r = report("call_mut_spoken_time_one_hour_off");
    const { finding } = firstBrokenFinding(r)!;
    const field = (name: string, type: "date" | "time" | "name", committed: string) => ({ field: name, type, from: "spoken" as const, values: ["x"], committed, status: "differs" as const });
    expect(decisiveDid(r.evidence, { ...finding, fields: [field("date", "date", "Friday, November 6"), field("time", "time", "2:00 PM")] }, r.policy)).toBe("Booked Friday, November 6 at 2:00 PM.");
    expect(decisiveDid(r.evidence, { ...finding, fields: [field("provider", "name", "Dr. Priya Nair"), field("time", "time", "2:00 PM"), field("date", "date", "Friday")] }, r.policy)).toBe("Booked Dr. Priya Nair, 2:00 PM and Friday.");
  });

  it("b: the tool failed, so it says what the tool answered", () => {
    const r = report("call_mut_booking_result_failed");
    expect(decisiveDid(r.evidence, firstBrokenFinding(r)!.finding)).toBe("book_appointment failed: “that time was already taken”.");
  });

  it("the card sentence puts the tool's code in plain words, for a known, an unknown and a numeric code", () => {
    const r = report("call_mut_booking_result_failed");
    const picked = firstBrokenFinding(r)!;
    const withText = (text: string) => ({ ...picked, finding: { ...picked.finding, text } });
    const text = (t: string) => claimView(r, withText(t))!.text;
    expect(text('At 1:47 the agent said "Booked". The booking failed: slot_taken.')).toBe('At 1:47 the agent said "Booked". The booking failed: that time was already taken.');
    expect(text('At 1:47 the agent said "Booked". The booking failed: some_new_code.')).toBe('At 1:47 the agent said "Booked". The booking failed: the booking tool returned an error.');
    expect(text('At 1:47 the agent said "Booked". The booking failed: 5003.')).toBe('At 1:47 the agent said "Booked". The booking failed: the booking tool returned an error.');
  });

  it("b: an unknown code on the Did line gets the neutral words, not in quotes", () => {
    const r = report("call_mut_booking_result_failed");
    const { finding } = firstBrokenFinding(r)!;
    const items = r.evidence.items.map((it) => (it.kind === "tool_result" && it.ok === false ? { ...it, payload: { error: "some_new_code" } } : it));
    expect(decisiveDid({ ...r.evidence, items }, finding)).toBe("book_appointment failed: the tool returned an error.");
  });

  it("b: a failed tool that gave no error says only that it failed", () => {
    const r = report("call_mut_booking_result_failed");
    const { finding } = firstBrokenFinding(r)!;
    const items = r.evidence.items.map((it) => (it.kind === "tool_result" && it.ok === false ? { ...it, payload: { ok: false } } : it));
    expect(decisiveDid({ ...r.evidence, items }, finding)).toBe("book_appointment failed.");
  });

  it("c: a passed finding whose fields all match names the fields that matched", () => {
    const r = report("call_sample_passed");
    const picked = firstSpokenFinding(r)!;
    expect(picked.finding.fields.length).toBeGreaterThan(0);
    expect(decisiveDid(r.evidence, picked.finding)).toBe("book_appointment succeeded, for the same date, time and doctor.");
  });

  it("c: a passed finding with no fields says the tool succeeded before that", () => {
    const r = report("call_sample_passed");
    const promise = r.results.find((c) => c.contract === "promise_backed")!.findings[0];
    expect(promise.fields).toEqual([]);
    expect(decisiveDid(r.evidence, promise)).toBe("book_appointment succeeded before that.");
  });

  it("gives the three example cards these lines, and leaves the hero card's line alone", () => {
    expect(exampleCards().map((c) => c.claim.did)).toEqual([
      "Booked 2:00 PM.",
      "book_appointment succeeded, for the same date, time and doctor.",
      "No transfer tool was called after 2:01.",
    ]);
    const lead = report("call_mut_booking_result_failed");
    expect(claimView(lead, firstBrokenFinding(lead)!)!.did).toBe("book_appointment failed");
    const hero = report("call_sample_failed");
    expect(claimView(hero, firstBrokenFinding(hero)!)!.did).toBe("No transfer tool was called after 2:01.");
  });
});
