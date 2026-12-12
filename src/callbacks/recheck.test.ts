// @vitest-environment node
import { beforeEach, describe, expect, it } from "vitest";
import { createFakeOpenDental, appointmentRow, fakeClock } from "@/schedule/opendental/fake";
import { createOpenDentalReader, resetGatesForTests } from "@/schedule/opendental/client";
import type { FoundRead, ScheduleRead } from "@/schedule/types";
import { findRebooking, visitSentence } from "./recheck";

beforeEach(() => resetGatesForTests());

/** When the original call ended. A new visit is one entered after it (with 2 minutes of clock skew). */
const CLICK = Date.UTC(2026, 11, 12, 18, 0, 0);
const AFTER = CLICK + 60_000;
const BEFORE = CLICK - 10 * 60_000;

let n = 100;
/** A found Open Dental row for a made-up patient 7, entered after the click, on a Monday in the practice's own wall time. */
const found = (over: Partial<FoundRead> = {}): FoundRead => ({
  source: "opendental",
  outcome: "found",
  recordId: String(++n),
  patientRef: "7",
  status: "Scheduled",
  active: true,
  startLocal: "2026-12-14 09:00:00",
  startOffsetMinutes: -480,
  createdAt: AFTER,
  createdOffsetMinutes: -480,
  changedAt: AFTER,
  changedOffsetMinutes: -480,
  note: "",
  op: 1,
  provNum: 2,
  lengthMinutes: 30,
  serverTimeMs: AFTER,
  readAtMs: AFTER,
  ...over,
});

describe("findRebooking", () => {
  it.each<[string, Partial<FoundRead>]>([
    ["another patient", { patientRef: "8" }],
    ["booked before the call", { createdAt: BEFORE }],
    ["entered just past the skew before the call ended", { createdAt: CLICK - 2 * 60_000 - 1 }],
    ["with no entry time", { createdAt: null }],
    ["cancelled", { active: false, status: "Broken" }],
    ["with a status Overhear does not know", { active: "unknown" }],
    ["with no start", { startLocal: null, startOffsetMinutes: null }],
  ])("does not take a visit %s", (_name, over) => {
    expect(findRebooking([found(over)], "7", CLICK)).toBeNull();
  });

  it("takes an active visit for the patient entered after the click", () => {
    const row = found();
    expect(findRebooking([row], "7", CLICK)).toEqual({ id: row.recordId, startLocal: "2026-12-14 09:00:00", provNum: 2 });
  });

  it("takes a visit booked at the call's end or within the skew before it, as when the desk books before clicking Rebooked", () => {
    expect(findRebooking([found({ createdAt: CLICK })], "7", CLICK)).not.toBeNull();
    expect(findRebooking([found({ createdAt: CLICK - 2 * 60_000 })], "7", CLICK)).not.toBeNull();
  });

  it("takes the soonest of several", () => {
    const later = found({ startLocal: "2026-12-21 09:00:00" });
    const sooner = found({ startLocal: "2026-12-15 15:30:00" });
    const soonest = found({ startLocal: "2026-12-15 08:00:00" });
    expect(findRebooking([later, sooner, soonest], "7", CLICK)?.id).toBe(soonest.recordId);
  });

  it("looks past other patients' visits, however soon", () => {
    const mine = found({ startLocal: "2026-12-20 09:00:00" });
    const theirs = found({ patientRef: "9", startLocal: "2026-12-13 09:00:00" });
    expect(findRebooking([theirs, mine], "7", CLICK)?.id).toBe(mine.recordId);
  });

  it("does not take the original appointment, even though it is active for the same patient", () => {
    const own = found();
    expect(findRebooking([own], "7", CLICK, { exclude: [own.recordId] })).toBeNull();
  });

  it("does not take a visit that has already begun, when the clock is given", () => {
    const begun = found({ startLocal: "2026-12-12 09:00:00" });
    const now = Date.UTC(2026, 11, 12, 18, 30, 0);
    expect(findRebooking([begun], "7", CLICK, { nowMs: now })).toBeNull();
    expect(findRebooking([begun], "7", CLICK)?.id).toBe(begun.recordId);
  });

  it("is never fooled by rows it could not read or that are absent", () => {
    const rows: ScheduleRead[] = [
      { source: "opendental", outcome: "absent", recordId: "5", readAtMs: AFTER },
      { source: "opendental", outcome: "could_not_read", recordId: null, reason: "unreadable_response", error: { code: "unreadable_response", message: "x", fix: "y" }, readAtMs: AFTER },
    ];
    expect(findRebooking(rows, "7", CLICK)).toBeNull();
    expect(findRebooking([], "7", CLICK)).toBeNull();
  });

  it("finds a visit in a listing the Open Dental reader made from the fake", async () => {
    const clock = fakeClock(AFTER);
    const fake = createFakeOpenDental({ now: clock.now });
    const stamp = (ms: number) => new Date(ms - 8 * 3_600_000).toISOString().slice(0, 19).replace("T", " ") + " -08:00";
    fake.upsert(appointmentRow(201, { PatNum: 7, AptDateTime: "2026-12-14 09:00:00 -08:00", SecDateTEntry: stamp(AFTER), DateTStamp: stamp(AFTER) }));
    fake.upsert(appointmentRow(202, { PatNum: 8, AptDateTime: "2026-12-14 08:00:00 -08:00", SecDateTEntry: stamp(AFTER), DateTStamp: stamp(AFTER) }));
    fake.upsert(appointmentRow(203, { PatNum: 7, AptDateTime: "2026-12-13 08:00:00 -08:00", SecDateTEntry: stamp(BEFORE), DateTStamp: stamp(BEFORE) }));
    const reader = createOpenDentalReader({ keys: { developerKey: "d", customerKey: "c" }, fetch: fake.fetch, now: clock.now, sleep: clock.sleep });
    const listing = await reader.listRange!("2026-12-12", "2027-02-10");
    if (listing.outcome !== "listed") throw new Error("not listed");
    expect(findRebooking(listing.reads, "7", CLICK)).toMatchObject({ id: "201", startLocal: "2026-12-14 09:00:00", provNum: 1 });
  });
});

describe("visitSentence", () => {
  it.each([
    ["2026-12-14 09:00:00", "Monday, December 14 at 9:00 AM"],
    ["2026-12-15 12:05:00", "Tuesday, December 15 at 12:05 PM"],
    ["2026-12-16 00:30:00", "Wednesday, December 16 at 12:30 AM"],
    ["2026-12-19 17:45:00", "Saturday, December 19 at 5:45 PM"],
  ])("%s is %s", (start, words) => {
    expect(visitSentence(start)).toBe(words);
  });

  it.each(["", "soon", "2026-13-01 09:00:00"])("says nothing for %j", (start) => {
    expect(visitSentence(start)).toBeNull();
  });
});
