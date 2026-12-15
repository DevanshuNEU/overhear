import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkSample } from "@/demo-samples";
import type { CallReport } from "@/report/schema";
import { callbackList } from "./rows";
import * as words from "./words";

const DAY = 24 * 60 * 60 * 1000;

/** A real eval case, run through the engine, as the demo samples are. */
const report = (id: string): CallReport => checkSample(JSON.parse(readFileSync(`eval/engine/cases/${id}.json`, "utf8"))).report;

/** The same call as another call: a new id, and the call moved by whole weeks (so "Friday" stays a Friday) plus a shift. */
function clone(r: CallReport, callId: string, weeks = 0, shiftMs = 0): CallReport {
  const c = structuredClone(r);
  c.callId = callId;
  c.evidence.callStartMs = (r.evidence.callStartMs ?? 0) + weeks * 7 * DAY + shiftMs;
  return c;
}

const NEVER = report("schedule-missing-never-created");
const DUPLICATE = report("schedule-duplicate-active");
const MOVED = report("schedule-time-moved-an-hour");
const PROVIDER = report("schedule-wrong-provider");
const FAILED_READ = report("schedule-read-failed-office-offline");
const REAL_PASSED = report("real-od-booked-on-schedule");
const TOOL_FAILED = report("mut-booking-result-failed");
// The practice is in Los Angeles in these cases. Its midnight before Friday, February 19, 2027 is 08:00 UTC.
const VISIT_MIDNIGHT_UTC = Date.UTC(2027, 1, 19, 8, 0, 0);

describe("callbackList: kinds from real reports", () => {
  const now = NEVER.evidence.callStartMs!;

  it("a booking that was never made is a row", () => {
    const out = callbackList({ reports: [NEVER], nowMs: now });
    expect(out.rows).toHaveLength(1);
    const row = out.rows[0];
    expect(row.kind).toBe("never_made");
    expect(row.schedule).toBe("Nothing at that time. The booking was never made.");
    expect(row.patient).toBe("Jordan Ellis");
    expect(row.told).toBe("Friday at 2 p.m.");
    expect(row.callId).toBe(NEVER.callId);
    expect(row.findingIndex).toBe(0);
    expect(row.calledAtMs).toBe(NEVER.evidence.callStartMs);
    expect(row.visit).toEqual({ date: "2027-02-19", time: "11:00" });
    expect(out.counts).toEqual({ checked: 1, onSchedule: 0, needCallback: 1, couldntCheck: 0, cantTell: 0, doctorUnconfirmed: 0 });
    expect(out.firstVisit).toEqual(row.visit);
  });

  it("two appointments found is booked twice", () => {
    const row = callbackList({ reports: [DUPLICATE], nowMs: now }).rows[0];
    expect(row.kind).toBe("booked_twice");
    // The rows are 11:00 AM Pacific; told in Eastern, that is 2:00 PM, so Told and Schedule use one clock.
    expect(row.schedule).toBe("Booked twice at 2:00 PM.");
  });

  it("a time that differs is a moved time, with how far", () => {
    const row = callbackList({ reports: [MOVED], nowMs: now }).rows[0];
    expect(row.kind).toBe("wrong_time");
    // Told 2 p.m. Eastern (the practice is on Pacific time, so its row is 11:00 AM there); the schedule holds 2:00 PM Pacific, said in the clock the agent used: 5:00 PM Eastern.
    expect(row.schedule).toBe("At 5:00 PM instead, three hours later.");
  });

  it("another provider than the one named is wrong provider, named from the practice list", () => {
    const row = callbackList({ reports: [PROVIDER], nowMs: now }).rows[0];
    expect(row.kind).toBe("wrong_provider");
    expect(row.schedule).toBe("With Dr. Nair instead.");
    expect(row.told).toBe("Friday at 2 p.m. with Dr. Osei");
  });

  it("a schedule that could not be read is listed apart with a plain reason", () => {
    const out = callbackList({ reports: [FAILED_READ], nowMs: now });
    expect(out.rows).toEqual([]);
    expect(out.couldntCheck).toHaveLength(1);
    expect(out.couldntCheck[0].reason).toBe("Open Dental didn't answer.");
    expect(out.couldntCheck[0].patient).toBe("Jordan Ellis");
    expect(out.counts).toEqual({ checked: 1, onSchedule: 0, needCallback: 0, couldntCheck: 1, cantTell: 0, doctorUnconfirmed: 0 });
    expect(out.firstVisit).toBeUndefined();
  });

  it("other unverified results each get their own reason", () => {
    const reason = (id: string) => {
      const out = callbackList({ reports: [report(id)], nowMs: now });
      return [...out.couldntCheck, ...out.doctorUnconfirmed, ...out.cantTell][0]?.reason;
    };
    expect(reason("schedule-read-before-settle")).toBe("Too soon after the call to tell.");
    expect(reason("schedule-other-patient")).toBe("The record on the schedule may belong to another patient.");
    expect(reason("schedule-missing-deleted-after-call")).toBe("The record changed after the call.");
    expect(reason("schedule-provider-list-not-read")).toBe("Couldn't match the doctor's name to the schedule.");
    expect(reason("schedule-provider-name-ambiguous")).toBe("Couldn't match the doctor's name to the schedule.");
    expect(reason("schedule-spring-forward-missing-hour")).toBe("The time zone is in doubt.");
    expect(reason("schedule-no-record-number")).toBe("The call gave no booking number to look up.");
    expect(reason("schedule-record-made-before-call")).toBe("The booking number points to a record made before the call.");
  });

  it("a booking found on the schedule has no row and counts as on the schedule", () => {
    const out = callbackList({ reports: [REAL_PASSED], nowMs: now });
    expect(out.rows).toEqual([]);
    expect(out.couldntCheck).toEqual([]);
    expect(out.counts).toEqual({ checked: 1, onSchedule: 1, needCallback: 0, couldntCheck: 0, cantTell: 0, doctorUnconfirmed: 0 });
    expect(out.checkedAtMs).not.toBeNull();
  });

  it("a booking deleted during the call is removed", () => {
    const row = callbackList({ reports: [report("schedule-broken-before-call-end")], nowMs: now }).rows[0];
    expect(row.kind).toBe("removed");
    expect(row.schedule).toBe("The booking was made, then taken off the schedule.");
  });

  it("a hold that was told as a booking is a booking never made", () => {
    const row = callbackList({ reports: [report("schedule-hold-only")], nowMs: now }).rows[0];
    expect(row.kind).toBe("never_made");
  });

  it("the agent said booked and the booking tool failed: a booking_failed row", () => {
    const out = callbackList({ reports: [TOOL_FAILED], nowMs: TOOL_FAILED.evidence.callStartMs! });
    expect(out.rows).toHaveLength(1);
    const row = out.rows[0];
    expect(row.kind).toBe("booking_failed");
    expect(row.schedule).toBe("The booking failed during the call.");
    expect(row.callId).toBe(TOOL_FAILED.callId);
    expect(row.told).toContain("2:00 p.m.");
    expect(out.counts).toEqual({ checked: 1, onSchedule: 0, needCallback: 1, couldntCheck: 0, cantTell: 0, doctorUnconfirmed: 0 });
    // No schedule was read for this call.
    expect(out.checkedAtMs).toBeNull();
  });
});

describe("callbackList: the whole morning", () => {
  const now = NEVER.evidence.callStartMs!;
  it("counts every booking and puts each in one place", () => {
    const out = callbackList({
      reports: [NEVER, DUPLICATE, MOVED, PROVIDER, FAILED_READ, REAL_PASSED, TOOL_FAILED].map((r, i) => clone(r, `call_${i}`)),
      nowMs: NEVER.evidence.callStartMs!,
    });
    expect(out.counts).toEqual({ checked: 7, onSchedule: 1, needCallback: 5, couldntCheck: 1, cantTell: 0, doctorUnconfirmed: 0 });
    expect(out.rows.map((r) => r.kind).sort()).toEqual(["booked_twice", "booking_failed", "never_made", "wrong_provider", "wrong_time"]);
    expect(out.couldntCheck).toHaveLength(1);
  });

  it("checkedAtMs is the latest schedule read", () => {
    const out = callbackList({ reports: [NEVER, REAL_PASSED], nowMs: 0 });
    const reads = [NEVER, REAL_PASSED].flatMap((r) => r.evidence.items.flatMap((i) => (i.kind === "schedule_read" ? [i.readAtMs] : [])));
    expect(out.checkedAtMs).toBe(Math.max(...reads));
  });

  it("a booking on the schedule with the doctor not confirmed counts as on the schedule, in its own group", () => {
    const out = callbackList({ reports: [report("schedule-provider-list-not-read")], nowMs: now });
    expect(out.couldntCheck).toEqual([]);
    expect(out.cantTell).toEqual([]);
    expect(out.doctorUnconfirmed).toHaveLength(1);
    expect(out.doctorUnconfirmed[0].reason).toBe("Couldn't match the doctor's name to the schedule.");
    expect(out.counts).toEqual({ checked: 1, onSchedule: 1, needCallback: 0, couldntCheck: 0, cantTell: 0, doctorUnconfirmed: 1 });
  });

  it("a booking whose schedule was reset after the call is its own group, not 'yet' and not on the schedule", () => {
    const reset = structuredClone(FAILED_READ);
    for (const res of reset.results) for (const f of res.findings) if (f.result === "unverified") f.gaps = ["schedule_reset"];
    const out = callbackList({ reports: [reset], nowMs: now });
    expect(out.couldntCheck).toEqual([]);
    expect(out.cantTell).toHaveLength(1);
    expect(out.counts).toEqual({ checked: 1, onSchedule: 0, needCallback: 0, couldntCheck: 0, cantTell: 1, doctorUnconfirmed: 0 });
  });

  it("five bookings with one on the schedule (doctor unconfirmed) and four reset read 1 of 5 on the schedule", () => {
    const doc = report("schedule-provider-list-not-read");
    const reset = structuredClone(FAILED_READ);
    for (const res of reset.results) for (const f of res.findings) if (f.result === "unverified") f.gaps = ["schedule_reset"];
    const reports = [doc, ...[1, 2, 3, 4].map((i) => clone(reset, `reset-${i}`))];
    const out = callbackList({ reports, nowMs: now });
    expect(out.counts).toMatchObject({ checked: 5, onSchedule: 1, cantTell: 4, couldntCheck: 0, doctorUnconfirmed: 1 });
  });

  it("an empty input is an empty list", () => {
    expect(callbackList({ reports: [], nowMs: 0 })).toEqual({
      rows: [],
      couldntCheck: [],
      cantTell: [],
      doctorUnconfirmed: [],
      counts: { checked: 0, onSchedule: 0, needCallback: 0, couldntCheck: 0, cantTell: 0, doctorUnconfirmed: 0 },
      checkedAtMs: null,
    });
  });

  it("a closed row from the desk hook leaves the list and the count", () => {
    const key = callbackList({ reports: [NEVER], nowMs: 0 }).rows[0].key;
    const out = callbackList({ reports: [NEVER], nowMs: 0, desk: { isClosed: (k) => k === key } });
    expect(out.rows).toEqual([]);
    expect(out.counts.needCallback).toBe(0);
  });
});

describe("callbackList: order", () => {
  it("sorts the soonest promised visit first, whatever order the reports came in", () => {
    const reports = [clone(NEVER, "c_late", 2), clone(NEVER, "c_soon", 0), clone(NEVER, "c_mid", 1)];
    const out = callbackList({ reports, nowMs: 0 });
    expect(out.rows.map((r) => r.callId)).toEqual(["c_soon", "c_mid", "c_late"]);
    expect(out.firstVisit).toEqual(out.rows[0].visit);
  });

  it("the same visit sorts by the earlier call", () => {
    const reports = [clone(NEVER, "c_later_call", 0, 60 * 60 * 1000), clone(NEVER, "c_earlier_call", 0, -60 * 60 * 1000)];
    expect(callbackList({ reports, nowMs: 0 }).rows.map((r) => r.callId)).toEqual(["c_earlier_call", "c_later_call"]);
  });

  it("a row whose visit is unknown sorts after rows that have one", () => {
    const noDate = clone(NEVER, "c_nodate", 0);
    noDate.evidence.callStartMs = null;
    const out = callbackList({ reports: [noDate, clone(NEVER, "c_dated", 3)], nowMs: 0 });
    expect(out.rows.map((r) => r.callId)).toEqual(["c_dated", "c_nodate"]);
    expect(out.rows[1].visit).toBeUndefined();
    expect(out.rows[1].urgency).toBeUndefined();
  });
});

describe("callbackList: urgency in the practice's zone", () => {
  const urgency = (nowMs: number) => callbackList({ reports: [NEVER], nowMs }).rows[0].urgency;

  it("one second before the practice's midnight the visit is tomorrow, at it the visit is today", () => {
    expect(urgency(VISIT_MIDNIGHT_UTC - 1000)).toBe("tomorrow");
    expect(urgency(VISIT_MIDNIGHT_UTC)).toBe("today");
  });

  it("midnight in UTC is not the practice's midnight", () => {
    // 00:00 UTC on the 19th is still the evening of the 18th in Los Angeles.
    expect(urgency(Date.UTC(2027, 1, 19, 0, 0, 0))).toBe("tomorrow");
  });

  it("the end of the visit day and the day after it", () => {
    expect(urgency(VISIT_MIDNIGHT_UTC + DAY - 1000)).toBe("today");
    expect(urgency(VISIT_MIDNIGHT_UTC + DAY)).toBeUndefined();
  });

  it("two days or more ahead has no badge", () => {
    expect(urgency(VISIT_MIDNIGHT_UTC - 2 * DAY)).toBeUndefined();
  });
});

describe("callbackList: who to call", () => {
  it("a row with no phone leaves it out", () => {
    const row = callbackList({ reports: [NEVER], nowMs: 0 }).rows[0];
    expect(row.phone).toBeUndefined();
    expect("phone" in row).toBe(false);
  });

  it("a phone given in meta is on the row and on a couldn't-check item", () => {
    const meta = { [NEVER.callId]: { phone: "(555) 010-2231" }, [FAILED_READ.callId]: { phone: "(555) 010-5128" } };
    const out = callbackList({ reports: [NEVER, FAILED_READ], nowMs: 0, meta });
    expect(out.rows[0].phone).toBe("(555) 010-2231");
    expect(out.couldntCheck[0].phone).toBe("(555) 010-5128");
  });
});

describe("words", () => {
  it("the mockup's schedule lines", () => {
    expect(words.SCHEDULE_WORDS.bookedTwice(["9:00 AM", "9:30 AM"])).toBe("Booked twice: 9:00 AM and 9:30 AM.");
    expect(words.SCHEDULE_WORDS.atTimeInstead("3:00 PM", 60)).toBe("At 3:00 PM instead, one hour later.");
    expect(words.SCHEDULE_WORDS.atTimeInstead("1:30 PM", -30)).toBe("At 1:30 PM instead, 30 minutes earlier.");
    expect(words.SCHEDULE_WORDS.withProvider("Dr. Torres")).toBe("With Dr. Torres instead.");
    expect(words.SCHEDULE_WORDS.withProvider(null)).toBe("With another provider instead.");
    expect(words.SCHEDULE_WORDS.bookingFailed).toBe("The booking failed during the call.");
  });

  it("no dash of any width in any word the list shows", () => {
    const all = JSON.stringify([words.SCHEDULE_WORDS.neverMade, words.SCHEDULE_WORDS.removed, words.COULDNT_CHECK_WORDS, words.URGENCY_WORDS]);
    expect(all).not.toMatch(/[–—]/);
  });
});

describe("callbackList: promises that are not bookings", () => {
  const now = TOOL_FAILED.evidence.callStartMs!;
  const SAMPLE_FAILED = checkSample(JSON.parse(readFileSync("eval/engine/cases/sample-failed.json", "utf8"))).report;

  /** The failed-booking call with its claim made about another kind of change, and the change tool read as that kind too. */
  function asChange(r: CallReport, kind: "cancel" | "update"): CallReport {
    const c = structuredClone(r);
    for (const d of c.detections) if (d.cls === "completion") d.kind = kind;
    for (const t of Object.values(c.policy.tools)) if (t.role === "change") t.kind = kind;
    return c;
  }

  it("a promised transfer that never happened is one row, with the reason the record gives", () => {
    const out = callbackList({ reports: [SAMPLE_FAILED], nowMs: now });
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0]).toMatchObject({ kind: "transfer_not_made", schedule: words.SCHEDULE_WORDS.transferNotMade });
    expect(out.counts.checked).toBe(0);
    expect(out.counts.needCallback).toBe(1);
  });

  it("a transfer finding that rests on a tool call read aloud is not a row", () => {
    const c = structuredClone(SAMPLE_FAILED);
    for (const d of c.detections) if (d.cls === "transfer") d.cls = "tool_syntax";
    expect(callbackList({ reports: [c], nowMs: now }).rows).toEqual([]);
  });

  it("a change the agent said was made, and that failed, is a row that says what the record shows", () => {
    const out = callbackList({ reports: [asChange(TOOL_FAILED, "cancel")], nowMs: now });
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0]).toMatchObject({ kind: "promise_not_kept", schedule: words.SCHEDULE_WORDS.promiseNotKept });
    expect(out.counts.checked).toBe(0);
  });

  it("a change that was never tried is a row too", () => {
    const c = asChange(TOOL_FAILED, "cancel");
    for (const t of Object.values(c.policy.tools)) if (t.role === "change") t.kind = "update";
    expect(callbackList({ reports: [c], nowMs: now }).rows[0]).toMatchObject({ kind: "promise_not_kept" });
  });

  it("a change whose tool had not answered, or answered fine, is not a broken promise", () => {
    const ok = asChange(TOOL_FAILED, "cancel");
    for (const it of ok.evidence.items) if (it.kind === "tool_result") it.ok = true;
    expect(callbackList({ reports: [ok], nowMs: now }).rows).toEqual([]);
    const unfinished = asChange(TOOL_FAILED, "cancel");
    const claim = unfinished.detections.find((d) => d.cls === "completion")!;
    for (const it of unfinished.evidence.items) if (it.kind === "tool_result") it.seq = claim.seq + 100;
    expect(callbackList({ reports: [unfinished], nowMs: now }).rows).toEqual([]);
  });

  it("a claim with no kind after a failed booking stays a booking row, with its booking actions", () => {
    const c = structuredClone(TOOL_FAILED);
    for (const d of c.detections) if (d.cls === "completion") delete d.kind;
    const out = callbackList({ reports: [c], nowMs: now });
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0].kind).toBe("booking_failed");
    expect(out.counts.checked).toBe(1);
  });
});
