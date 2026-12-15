// @vitest-environment node
// The shared look and its throttle: what both copies rely on.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { checkSample } from "@/demo-samples";
import type { CallReport } from "@/report/schema";
import type { ScheduleReader } from "@/schedule/reader";
import type { DayListing, FoundRead, ScheduleRead } from "@/schedule/types";
import { keptAnswer, MIN_RECHECK_MS, newThrottleState, recheckThrottled, type RunDeps } from "./recheck-run";

const NEVER: CallReport = checkSample(JSON.parse(readFileSync("eval/engine/cases/schedule-missing-never-created.json", "utf8"))).report;
const KEY = `${NEVER.callId}:booked_on_schedule:0`;
const NOW = Date.UTC(2027, 1, 18, 22, 0, 0);
const CALL_END = 1802973600000 + 90_000;
const PATIENT = "1042";

let n = 500;
const row = (over: Partial<FoundRead> = {}): FoundRead => ({
  source: "opendental",
  outcome: "found",
  recordId: String(++n),
  patientRef: PATIENT,
  status: "Scheduled",
  active: true,
  startLocal: "2027-02-22 09:00:00",
  startOffsetMinutes: -480,
  createdAt: CALL_END + 30_000,
  createdOffsetMinutes: -480,
  changedAt: CALL_END + 30_000,
  changedOffsetMinutes: -480,
  note: "n",
  op: 1,
  provNum: 2,
  lengthMinutes: 30,
  serverTimeMs: NOW,
  readAtMs: NOW,
  ...over,
});
const listed = (...reads: ScheduleRead[]): DayListing => ({ outcome: "listed", reads, readAtMs: NOW });
const unreadable: ScheduleRead = { source: "opendental", outcome: "could_not_read", recordId: null, reason: "unreadable_response", error: { code: "unreadable_response", message: "x", fix: "y" }, readAtMs: NOW };

function setup(over: Partial<RunDeps> = {}, listing: DayListing = listed()) {
  const listRange = vi.fn<NonNullable<ScheduleReader["listRange"]>>(async () => listing);
  const deps: RunDeps = {
    now: () => NOW,
    report: () => NEVER,
    reader: async () => ({ source: "opendental", readById: vi.fn(), listDay: vi.fn(), listRange }),
    providers: "none",
    defaultTz: "America/Los_Angeles",
    ...over,
  };
  return { deps, listRange };
}

describe("recheckThrottled", () => {
  it("finds the new visit", async () => {
    const { deps, listRange } = setup({}, listed(row()));
    expect(await recheckThrottled(newThrottleState(), NEVER.callId, KEY, deps)).toEqual({ status: "found", startLocal: "2027-02-22 09:00:00" });
    expect(listRange).toHaveBeenCalledWith("2027-02-18", "2027-03-20", undefined, PATIENT);
  });

  it("names the doctor only when it is given a doctor list", async () => {
    const { deps } = setup({ providers: async () => ({ v: 1, status: "read", list: [{ id: "2", names: ["Dr. Nair"] }] }) }, listed(row()));
    expect(await recheckThrottled(newThrottleState(), NEVER.callId, KEY, deps)).toEqual({ status: "found", startLocal: "2027-02-22 09:00:00", provider: "Dr. Nair" });
  });

  it("is missing when the schedule holds no new visit, and skips another patient's and the call's own", async () => {
    const { deps } = setup({}, listed(row({ patientRef: "88123" }), row({ recordId: "9187" })));
    expect(await recheckThrottled(newThrottleState(), NEVER.callId, KEY, deps)).toEqual({ status: "missing" });
  });

  it("is read_failed when a row could not be read, not missing", async () => {
    const { deps } = setup({}, listed(unreadable));
    expect(await recheckThrottled(newThrottleState(), NEVER.callId, KEY, deps)).toEqual({ status: "read_failed" });
  });

  it("is read_failed when the listing fails or the reader cannot be made", async () => {
    const failed: DayListing = { outcome: "could_not_read", reason: "office_unreachable", error: { code: "office_unreachable", message: "x", fix: "y" }, readAtMs: NOW };
    expect(await recheckThrottled(newThrottleState(), NEVER.callId, KEY, setup({}, failed).deps)).toEqual({ status: "read_failed" });
    const broken = setup({ reader: async () => { throw new Error("no keys"); } }).deps;
    expect(await recheckThrottled(newThrottleState(), NEVER.callId, KEY, broken)).toEqual({ status: "read_failed" });
  });

  it("is cant_check without a report, for a foreign key, and with no practice zone to use", async () => {
    const none = setup({ report: () => undefined });
    expect(await recheckThrottled(newThrottleState(), NEVER.callId, KEY, none.deps)).toEqual({ status: "cant_check" });
    expect(none.listRange).not.toHaveBeenCalled();
    expect(await recheckThrottled(newThrottleState(), NEVER.callId, "call_other:booked_on_schedule:0", setup().deps)).toEqual({ status: "cant_check" });
    const bare = structuredClone(NEVER);
    delete bare.policy.schedule;
    const noZone = setup({ report: () => bare, defaultTz: null });
    expect(await recheckThrottled(newThrottleState(), NEVER.callId, KEY, noZone.deps)).toEqual({ status: "cant_check" });
    expect(noZone.listRange).not.toHaveBeenCalled();
    const fallback = setup({ report: () => bare, defaultTz: "America/Los_Angeles" }, listed(row()));
    expect(await recheckThrottled(newThrottleState(), NEVER.callId, KEY, fallback.deps)).toMatchObject({ status: "found" });
  });

  it("answers from the kept result inside the throttle window and reads again after it", async () => {
    let t = NOW;
    const { deps, listRange } = setup({ now: () => t });
    const state = newThrottleState();
    await recheckThrottled(state, NEVER.callId, KEY, deps);
    t += MIN_RECHECK_MS - 1;
    await recheckThrottled(state, NEVER.callId, KEY, deps);
    expect(listRange).toHaveBeenCalledTimes(1);
    t += 1;
    await recheckThrottled(state, NEVER.callId, KEY, deps);
    expect(listRange).toHaveBeenCalledTimes(2);
  });

  it("keeps at most 200 fresh answers and evicts the oldest first", async () => {
    const t = NOW;
    const { deps } = setup({ now: () => t });
    const state = newThrottleState();
    const keyOf = (i: number) => `${NEVER.callId}:booked_on_schedule:${i}`;
    for (let i = 0; i <= 200; i++) await recheckThrottled(state, NEVER.callId, keyOf(i), deps);
    expect(state.last.size).toBe(200);
    expect(state.last.has(`${NEVER.callId}|${keyOf(0)}`)).toBe(false);
    expect(keptAnswer(state, NEVER.callId, keyOf(1), t)).toBeDefined();
    expect(keptAnswer(state, NEVER.callId, keyOf(200), t)).toBeDefined();
  });

  it("shares one read between asks that arrive together", async () => {
    const { deps, listRange } = setup();
    const state = newThrottleState();
    const [a, b, c] = await Promise.all([1, 2, 3].map(() => recheckThrottled(state, NEVER.callId, KEY, deps)));
    expect(listRange).toHaveBeenCalledTimes(1);
    expect(a).toEqual(b);
    expect(b).toEqual(c);
    expect(state.inflight.size).toBe(0);
  });

  it("keeps separate state per mode: one state's answer is never the other's", async () => {
    const hosted = newThrottleState();
    const local = newThrottleState();
    const first = setup({}, listed());
    const second = setup({}, listed(row()));
    expect(await recheckThrottled(hosted, NEVER.callId, KEY, first.deps)).toEqual({ status: "missing" });
    expect(await recheckThrottled(local, NEVER.callId, KEY, second.deps)).toMatchObject({ status: "found" });
    expect(first.listRange).toHaveBeenCalledTimes(1);
    expect(second.listRange).toHaveBeenCalledTimes(1);
  });
});

describe("recheck-run.ts stays free of either copy", () => {
  it("imports nothing from @/db, @/clinic or @/app", () => {
    const text = readFileSync("src/callbacks/recheck-run.ts", "utf8");
    expect(text).not.toMatch(/from "@\/(db|clinic|app)[/"]/);
  });
});

describe("kept answers expire", () => {
  it("drops an answer older than MIN_RECHECK_MS when another is looked up, so none is kept past its use", async () => {
    let now = NOW;
    const { deps } = setup({ now: () => now }, listed(row()));
    const state = newThrottleState();
    await recheckThrottled(state, NEVER.callId, KEY, deps);
    expect(state.last.size).toBe(1);
    now += MIN_RECHECK_MS + 1;
    expect(keptAnswer(state, NEVER.callId, "other-key", now)).toBeUndefined();
    expect(state.last.size).toBe(0);
  });

  it("drops an old answer when a new one is stored", async () => {
    const now = NOW;
    const { deps } = setup({ now: () => now }, listed(row()));
    const state = newThrottleState();
    state.last.set("old|slot", { at: now - MIN_RECHECK_MS - 5, result: { status: "missing" } });
    await recheckThrottled(state, NEVER.callId, KEY, deps);
    expect([...state.last.keys()]).toEqual([`${NEVER.callId}|${KEY}`]);
  });
});

describe("allowedVisits", () => {
  it("counts only visits in the allowed list, and says missing otherwise", async () => {
    const mine = row({ recordId: "801" });
    const theirs = row({ recordId: "802", startLocal: "2027-02-20 09:00:00" });
    const a = setup({ allowedVisits: () => ({ ids: ["801"], complete: true }) }, listed(theirs, mine));
    expect(await recheckThrottled(newThrottleState(), NEVER.callId, KEY, a.deps)).toMatchObject({ status: "found", startLocal: "2027-02-22 09:00:00" });
    const b = setup({ allowedVisits: () => ({ ids: [], complete: true }) }, listed(theirs, mine));
    expect(await recheckThrottled(newThrottleState(), NEVER.callId, KEY, b.deps)).toEqual({ status: "missing" });
  });

  it("says cant_check, not missing, when a vouched call's bookings are no longer known", async () => {
    const theirs = row({ recordId: "802" });
    const gone = setup({ allowedVisits: () => ({ ids: ["801"], complete: false }) }, listed(theirs));
    expect(await recheckThrottled(newThrottleState(), NEVER.callId, KEY, gone.deps)).toEqual({ status: "cant_check" });
    const stillFound = setup({ allowedVisits: () => ({ ids: ["801"], complete: false }) }, listed(row({ recordId: "801" })));
    expect(await recheckThrottled(newThrottleState(), NEVER.callId, KEY, stillFound.deps)).toMatchObject({ status: "found" });
  });

  it("never hands an answer kept for one scope to another", async () => {
    const state = newThrottleState();
    const wide = setup({ allowedVisits: () => ({ ids: ["801"], complete: true }), scope: "a,b" }, listed(row({ recordId: "801" })));
    expect(await recheckThrottled(state, NEVER.callId, KEY, wide.deps)).toMatchObject({ status: "found" });
    const narrow = setup({ allowedVisits: () => ({ ids: [], complete: true }), scope: "a" }, listed(row({ recordId: "801" })));
    expect(await recheckThrottled(state, NEVER.callId, KEY, narrow.deps)).toEqual({ status: "missing" });
  });
});

describe("an unreadable row under an allowed list", () => {
  const named = (id: string | null): ScheduleRead => ({ ...(unreadable as object), recordId: id } as ScheduleRead);
  const run = (allowed: string[], ...reads: ScheduleRead[]) => recheckThrottled(newThrottleState(), NEVER.callId, KEY, setup({ allowedVisits: () => ({ ids: allowed, complete: true }) }, listed(...reads)).deps);

  it("does not fail the answer over another visitor's unreadable row", async () => {
    expect(await run(["801"], named("999"))).toEqual({ status: "missing" });
  });

  it("fails the answer over an unreadable row with no record id", async () => {
    expect(await run(["801"], named(null))).toEqual({ status: "read_failed" });
  });

  it("fails the answer over an unreadable row that is in the allowed list", async () => {
    expect(await run(["801"], named("801"))).toEqual({ status: "read_failed" });
  });

  it("without an allowed list (local) any unreadable row still fails the answer", async () => {
    const { deps } = setup({}, listed(named("999")));
    expect(await recheckThrottled(newThrottleState(), NEVER.callId, KEY, deps)).toEqual({ status: "read_failed" });
  });
});
