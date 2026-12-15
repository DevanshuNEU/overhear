// @vitest-environment node
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkSample } from "@/demo-samples";
import type { CallReport } from "@/report/schema";
import type { ScheduleReader } from "@/schedule/reader";
import type { DayListing, FoundRead, ScheduleRead } from "@/schedule/types";

vi.mock("@/lib/env", () => ({ env: { RETELL_API_KEY: "key_test_secret", RETELL_AGENT_ID: "agent_demo" }, clinicBackendSettings: () => ({ backend: "opendental", dailyCap: 20 }) }));

import { allowRecheck, MIN_RECHECK_MS, PER_IP, plausibleRebookedAt, recheckRebooking, resetRechecks, type RecheckDeps } from "./recheck";

const NEVER: CallReport = checkSample(JSON.parse(readFileSync("eval/engine/cases/schedule-missing-never-created.json", "utf8"))).report;
const KEY = `${NEVER.callId}:booked_on_schedule:0`;
const NOW = Date.UTC(2027, 1, 18, 22, 0, 0);
const CLICK = NOW - 60_000;
/** When the case's call ended: the anchor for a new visit. */
const CALL_END = 1802973600000 + 90_000;
/** The patient the case's booking tool names (its recordPatient path). */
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
  note: "overhear-demo:abc123",
  op: 1,
  provNum: 2,
  lengthMinutes: 30,
  serverTimeMs: NOW,
  readAtMs: NOW,
  ...over,
});
const listed = (...reads: ScheduleRead[]): DayListing => ({ outcome: "listed", reads, readAtMs: NOW });
const READ_FAILED: DayListing = { outcome: "could_not_read", reason: "office_unreachable", error: { code: "office_unreachable", message: "x", fix: "y" }, readAtMs: NOW };

let listRange: ReturnType<typeof vi.fn<NonNullable<ScheduleReader["listRange"]>>>;
/** A second call of the same browser. Its report says it booked every appointment number a test might list. */
const SECOND = "call_aaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const second = (): CallReport => {
  const r = structuredClone(NEVER);
  r.callId = SECOND;
  for (let i = 400; i < 1400; i++) r.evidence.items.push({ kind: "schedule_read", seq: 9000 + i, row: { id: String(i) } } as unknown as CallReport["evidence"]["items"][number]);
  return r;
};
const deps = (over: Partial<RecheckDeps> = {}): RecheckDeps => ({
  now: () => NOW,
  report: (id) => (id === SECOND ? second() : NEVER),
  vouchedCallIds: [SECOND],
  backend: "opendental",
  reader: async () => ({ source: "opendental", readById: vi.fn(), listDay: vi.fn(), listRange }),
  providers: async () => ({ v: 1, status: "read", list: [{ id: "2", names: ["Dr. Nair", "Asha Nair"] }, { id: "3", names: ["Dr. Osei"] }] }),
  ...over,
});

beforeEach(() => {
  resetRechecks();
  listRange = vi.fn(async () => listed());
});

describe("recheckRebooking", () => {
  it("finds the new visit and answers only its start and doctor", async () => {
    const mine = row();
    listRange.mockResolvedValue(listed(mine));
    const answer = await recheckRebooking(NEVER.callId, KEY, CLICK, deps());
    expect(answer).toEqual({ status: "found", startLocal: "2027-02-22 09:00:00", provider: "Dr. Nair" });
    // Only this patient's rows are asked for.
    expect(listRange).toHaveBeenCalledWith("2027-02-18", "2027-03-20", undefined, PATIENT);
  });

  it("says found without a doctor when the doctor is not one the demo clinic names", async () => {
    listRange.mockResolvedValue(listed(row({ provNum: 99 })));
    expect(await recheckRebooking(NEVER.callId, KEY, CLICK, deps())).toEqual({ status: "found", startLocal: "2027-02-22 09:00:00" });
  });

  it("never hands back another patient's visit, id or note, even a sooner one", async () => {
    const theirs = row({ patientRef: "88123", recordId: "777", startLocal: "2027-02-19 08:00:00", note: "overhear-demo:someone-else" });
    const mine = row({ startLocal: "2027-03-01 10:30:00", provNum: 3 });
    listRange.mockResolvedValue(listed(theirs, mine));
    const answer = await recheckRebooking(NEVER.callId, KEY, CLICK, deps());
    expect(answer).toEqual({ status: "found", startLocal: "2027-03-01 10:30:00", provider: "Dr. Osei" });
    const text = JSON.stringify(answer);
    for (const secret of ["88123", "777", "someone-else", PATIENT, mine.recordId]) expect(text).not.toContain(secret);
  });

  it("is not found when the only visits are another patient's, the call's own booking, or booked before the call", async () => {
    listRange.mockResolvedValue(listed(row({ patientRef: "88123" }), row({ recordId: "9187" }), row({ createdAt: CALL_END - 10 * 60_000 })));
    expect(await recheckRebooking(NEVER.callId, KEY, CLICK, deps())).toEqual({ status: "missing" });
  });

  it("finds a visit booked before the Rebooked click, as long as it came after the call", async () => {
    listRange.mockResolvedValue(listed(row({ createdAt: CALL_END + 60_000 })));
    expect(await recheckRebooking(NEVER.callId, KEY, NOW - 1000, deps())).toMatchObject({ status: "found" });
  });

  it("is missing for an empty schedule", async () => {
    expect(await recheckRebooking(NEVER.callId, KEY, CLICK, deps())).toEqual({ status: "missing" });
  });

  it("says the read failed, never missing, when the schedule could not be read", async () => {
    listRange.mockResolvedValue(READ_FAILED);
    expect(await recheckRebooking(NEVER.callId, KEY, CLICK, deps())).toEqual({ status: "read_failed" });
  });

  it("says the read failed when the reader cannot be made or throws", async () => {
    expect(await recheckRebooking(NEVER.callId, KEY, CLICK, deps({ reader: async () => { throw new Error("no keys"); } }))).toEqual({ status: "read_failed" });
    resetRechecks();
    listRange.mockRejectedValue(new Error("boom"));
    expect(await recheckRebooking(NEVER.callId, KEY, CLICK, deps())).toEqual({ status: "read_failed" });
  });

  it("does not say missing over a row it could not read, since that could be the new visit", async () => {
    const unreadable: ScheduleRead = { source: "opendental", outcome: "could_not_read", recordId: null, reason: "unreadable_response", error: { code: "unreadable_response", message: "x", fix: "y" }, readAtMs: NOW };
    listRange.mockResolvedValue(listed(unreadable));
    expect(await recheckRebooking(NEVER.callId, KEY, CLICK, deps())).toEqual({ status: "read_failed" });
    listRange.mockResolvedValue(listed(unreadable, row()));
    resetRechecks();
    expect(await recheckRebooking(NEVER.callId, KEY, CLICK, deps())).toMatchObject({ status: "found" });
  });

  describe("cannot check", () => {
    it("when the server no longer keeps the call's report", async () => {
      expect(await recheckRebooking(NEVER.callId, KEY, CLICK, deps({ report: () => undefined }))).toEqual({ status: "cant_check" });
      expect(listRange).not.toHaveBeenCalled();
    });

    it("when the patient on the booking cannot be told, and reads nothing", async () => {
      const unknown = structuredClone(NEVER);
      for (const tool of Object.values(unknown.policy.tools)) delete tool.recordPatient;
      expect(await recheckRebooking(NEVER.callId, KEY, CLICK, deps({ report: () => unknown }))).toEqual({ status: "cant_check" });
      expect(listRange).not.toHaveBeenCalled();
    });

    it("for a key that is not a row of this call", async () => {
      expect(await recheckRebooking(NEVER.callId, "call_other:booked_on_schedule:0", CLICK, deps())).toEqual({ status: "cant_check" });
      expect(await recheckRebooking(NEVER.callId, `${NEVER.callId}:booked_on_schedule:9`, CLICK, deps())).toEqual({ status: "cant_check" });
    });

    it("on the local backend, and for a reader that cannot list a range", async () => {
      expect(await recheckRebooking(NEVER.callId, KEY, CLICK, deps({ backend: "local" }))).toEqual({ status: "cant_check" });
      resetRechecks();
      const noRange = deps({ reader: async () => ({ source: "opendental", readById: vi.fn(), listDay: vi.fn() }) });
      expect(await recheckRebooking(NEVER.callId, KEY, CLICK, noRange)).toEqual({ status: "cant_check" });
    });
  });

  describe("throttle", () => {
    it("reads once for asks inside the gap, and again after it", async () => {
      let now = NOW;
      const d = deps({ now: () => now });
      await recheckRebooking(NEVER.callId, KEY, CLICK, d);
      now += MIN_RECHECK_MS - 1;
      await recheckRebooking(NEVER.callId, KEY, CLICK, d);
      expect(listRange).toHaveBeenCalledTimes(1);
      now += 1;
      await recheckRebooking(NEVER.callId, KEY, CLICK, d);
      expect(listRange).toHaveBeenCalledTimes(2);
    });

    it("shares one read between asks that arrive together", async () => {
      await Promise.all([recheckRebooking(NEVER.callId, KEY, CLICK, deps()), recheckRebooking(NEVER.callId, KEY, CLICK, deps())]);
      expect(listRange).toHaveBeenCalledTimes(1);
    });

    it("keys the gap on the row alone, so a different Rebooked time buys no extra read", async () => {
      await recheckRebooking(NEVER.callId, KEY, CLICK, deps());
      await recheckRebooking(NEVER.callId, KEY, CLICK + 1000, deps());
      expect(listRange).toHaveBeenCalledTimes(1);
    });

    it("holds one address to its asks a minute", () => {
      for (let i = 0; i < PER_IP.limit; i++) expect(allowRecheck("10.1.1.1")).toEqual({ allowed: true });
      expect(allowRecheck("10.1.1.1")).toMatchObject({ allowed: false });
      expect(allowRecheck("10.1.1.2")).toEqual({ allowed: true });
    });
  });
});

describe("plausibleRebookedAt", () => {
  it.each([
    [NOW - 1000, true],
    [NOW + 60_000, true],
    [NOW + 10 * 60_000, false],
    [NOW - 25 * 60 * 60_000, false],
    [0, false],
    [-5, false],
    [1.5, false],
    ["1", false],
    [null, false],
    [Number.NaN, false],
  ])("%s is %s", (ms, ok) => {
    expect(plausibleRebookedAt(ms, NOW)).toBe(ok);
  });
});
