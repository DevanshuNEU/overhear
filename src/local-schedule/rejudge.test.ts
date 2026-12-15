// @vitest-environment node
// The second engine pass: pull, then tick, then the verdict changes. Real engine, real pull store, real check store in a temporary
// OVERHEAR_HOME, the in-memory Open Dental on a fake clock, and a fake Retell. Nothing touches the network.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { analyzeRetellCall } from "@/engine/analyze";
import { ev, type ItemSpec } from "@/engine/testing/build";
import { toRetell } from "@/engine/testing/retell";
import type { Analyze } from "@/pull/pull";
import { clearPulls, getOutcome, getProgress, hasRawForTests, dropRawForTests, pulledChecking, pulledNotConnected, retryCall, startPull, whenSettled, rejudge } from "@/pull/pull";
import { callbackView } from "@/callbacks/view";
import { pulledReports } from "@/pull/pull";
import { appointmentRow, createFakeOpenDental, fakeClock, providerRow } from "@/schedule/opendental/fake";
import { createOpenDentalReader, resetGatesForTests } from "@/schedule/opendental/client";
import { fileNameFor, listChecks, localCheckStore } from "@/schedule/store";
import { enrollChecks } from "./enroll";
import { serverClockFor } from "@/schedule/read-helpers";
import type { CheckFile } from "@/schedule/check-file";
import { checkingStatus, reportAfterChecking } from "./status";
import { newCheck } from "@/schedule/lifecycle";
import { laterRecordIdsFor, providersForCall, rejudgeChecked, rejudgeStored, scheduleFor } from "./rejudge";
import { forgetProviders, loadProviders, nextStored, saveProviders } from "@/schedule/providers-store";
import type { ScheduleProviders } from "@/report/schema";
import { resetTickForTests, scheduleTick, type TickDeps } from "./tick";

const KEYS = { developerKey: "DEVKEYabc123", customerKey: "CUSTKEYdef456" };
const RETELL_KEY = "key_REJUDGETEST0123456789abcdef";
// Monday 14 December 2026, 07:00 Pacific. The call lasts one minute and the policy settles for one minute.
const START = Date.UTC(2026, 11, 14, 15, 0, 0);
const END = START + 60_000;
const DUE = END + 60_000;
const CALL = "call_rejudge";
const REF = "5001";

const tool = (id: string, name: string, args: Record<string, unknown>, payload: unknown): ItemSpec[] => [
  { kind: "tool_call", id, name, args },
  { kind: "tool_result", id, ok: null, platformOk: true, payload },
];
const record = () => ({
  ...(toRetell(
    ev(
      [
        ...tool("tc_1", "check_availability", {}, { slots: [{ id: "s-1", providerId: "p-1", providerName: "Dr. Priya Nair", status: "open", startsAt: "2026-12-14T19:00:00.000Z" }] }),
        ...tool("tc_2", "verify_patient", { name: "Jordan Ellis", dob: "1985-03-14" }, { verified: true, patientId: "pt-1", patientName: "Jordan Ellis" }),
        ...tool("tc_3", "book_appointment", { slotId: "s-1", patientId: "pt-1" }, { ok: true, appointmentId: Number(REF) }),
        { kind: "turn", role: "agent", text: "You're booked for Monday, December 14 at 2 PM with Dr. Priya Nair.", startSec: 30, interrupted: null },
      ],
      { callId: CALL, callStartMs: START, callFields: { duration_ms: 60_000 } },
    ),
  ) as object),
  agent_id: "agent_demo",
  call_status: "ended",
  start_timestamp: START,
  duration_ms: 60_000,
});

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
let retellGets: number;
const retellFetch = (async (input: RequestInfo | URL) => {
  const url = new URL(String(input));
  if (url.pathname === "/v3/list-calls") return json({ items: [{ call_id: CALL, call_status: "ended", start_timestamp: START, duration_ms: 60_000, agent_id: "agent_demo" }], has_more: false });
  retellGets++;
  return json(record());
}) as typeof fetch;
const retellTune = { key: RETELL_KEY, fetch: retellFetch, baseURL: "http://stub.test", sleep: async () => undefined, jitter: () => 0 };

let root: string;
let clock: ReturnType<typeof fakeClock>;
let fake: ReturnType<typeof createFakeOpenDental>;

/** The engine as the local analyzer wires it, with a policy for the practice's zone. */
function analyzer(practiceTz?: string): Analyze {
  return (raw, schedule) => {
    const first = analyzeRetellCall(raw, { tz: "UTC", demoAgentId: "agent_demo" });
    if (first.kind !== "report" || practiceTz === undefined) return analyzeRetellCall(raw, { tz: "UTC", demoAgentId: "agent_demo", ...(schedule ? { schedule } : {}) });
    const policy = structuredClone(first.report.policy);
    policy.schedule = { ...policy.schedule!, practiceTz };
    return analyzeRetellCall(raw, { tz: "UTC", policy, ...(schedule ? { schedule } : {}) });
  };
}

async function pullOne(analyze: Analyze = analyzer()) {
  const id = startPull({ n: 1, analyze, ...retellTune });
  await whenSettled(id);
  return id;
}

const deps = (over: TickDeps = {}): TickDeps => ({
  keys: async () => KEYS,
  reader: (keys) => createOpenDentalReader({ keys, fetch: fake.fetch, now: clock.now, sleep: clock.sleep, minGapMs: 0, maxAttempts: 1 }),
  now: clock.now,
  ...over,
});
const verdictOf = () => {
  const out = getOutcome(CALL)?.outcome;
  return out?.kind === "report" ? out.report.verdict : undefined;
};
const row = (pullId: string) => getProgress(pullId)!.rows[0];
const aptRow = (over: Record<string, unknown> = {}) =>
  appointmentRow(Number(REF), { ProvNum: 3, AptDateTime: "2026-12-14 11:00:00 -08:00", SecDateTEntry: "2026-12-14 07:00:30 -08:00", DateTStamp: "2026-12-14 07:00:30 -08:00", ...over });

beforeEach(() => {
  resetGatesForTests();
  resetTickForTests();
  retellGets = 0;
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "overhear-rejudge-")));
  vi.stubEnv("OVERHEAR_HOME", path.join(root, "home"));
  clock = fakeClock(DUE - 30_000);
  fake = createFakeOpenDental({ now: clock.now, ...KEYS });
  // The practice's doctors: the booking in the call is with Dr. Priya Nair, ProvNum 3.
  fake.setProviders([providerRow(3, { FName: "Priya", LName: "Nair" }), providerRow(4, { FName: "Samuel", LName: "Osei" })]);
});
afterEach(() => {
  clearPulls();
  (globalThis as { __overhearPulls?: unknown }).__overhearPulls = undefined;
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("pull, then tick, then the verdict changes", () => {
  it("Passed when the booking is found, after the Checking state", async () => {
    fake.upsert(aptRow());
    const pullId = await pullOne();
    expect(pulledReports()).toHaveLength(1);
    // First tick: enrolled, nothing to read yet. The call is being checked: no verdict on the row.
    await scheduleTick(deps());
    expect(pulledChecking().has(CALL)).toBe(true);
    expect(row(pullId)).toMatchObject({ state: "report", checking: true });
    expect(row(pullId).verdict).toBeUndefined();
    expect(await checkingStatus(CALL, clock.now())).toEqual({ dueInSec: 30 });
    // The settle time passes and the schedule is read: Passed.
    clock.advance(40_000);
    await scheduleTick(deps());
    expect(pulledChecking().has(CALL)).toBe(false);
    expect(row(pullId)).toMatchObject({ state: "report", verdict: "passed" });
    expect(row(pullId).checking).toBeUndefined();
    expect(verdictOf()).toBe("passed");
    expect(await checkingStatus(CALL, clock.now())).toBeNull();
  });

  it("Failed when the booking was never made, only after two samples, and Checking until then", async () => {
    const pullId = await pullOne();
    await scheduleTick(deps());
    clock.advance(40_000);
    // First sample of an absence: the history is held back, so it is still Checking and nothing is Failed.
    await scheduleTick(deps());
    expect((await listChecks()).checks[0].state).toBe("pending");
    expect(row(pullId)).toMatchObject({ checking: true });
    expect(verdictOf()).not.toBe("failed");
    clock.advance(16_000);
    await scheduleTick(deps());
    expect(verdictOf()).not.toBe("failed");
    clock.advance(31_000);
    await scheduleTick(deps());
    expect((await listChecks()).checks[0].state).toBe("ghost");
    expect(verdictOf()).toBe("failed");
    expect(row(pullId)).toMatchObject({ verdict: "failed" });
    expect(row(pullId).checking).toBeUndefined();
  });

  it("is unverified, never Failed, when the read failures run out, and says Checking while it retries", async () => {
    fake.upsert(aptRow());
    fake.setOfficeOffline(true);
    const pullId = await pullOne();
    await scheduleTick(deps());
    clock.advance(40_000);
    await scheduleTick(deps());
    // One failed read, a retry waiting: still being checked.
    expect((await listChecks()).checks[0].retry).not.toBeNull();
    expect(row(pullId)).toMatchObject({ checking: true });
    for (let i = 0; i < 8; i++) {
      clock.advance(16 * 60_000);
      await scheduleTick(deps());
    }
    const check = (await listChecks()).checks[0];
    expect(check.state).toBe("read_failed");
    expect(check.retry).toBeNull();
    expect(verdictOf()).toBe("needs_review");
    expect(row(pullId)).toMatchObject({ state: "report", verdict: "needs_review" });
    expect(row(pullId).checking).toBeUndefined();
    const out = getOutcome(CALL)!.outcome;
    expect(out.kind === "report" && out.report.results.find((r) => r.contract === "booked_on_schedule")?.findings[0].result).toBe("unverified");
  });
});

describe("the clock rule", () => {
  it("a time that differs fails when the practice zone is verified by the server's own stamp", async () => {
    fake.upsert(aptRow({ AptDateTime: "2026-12-14 12:00:00 -08:00" }));
    await pullOne();
    await scheduleTick(deps());
    clock.advance(40_000);
    await scheduleTick(deps());
    expect((await listChecks()).checks[0].reads[0].clock).toBe("offset_verified");
    expect(verdictOf()).toBe("failed");
  });

  it("the same difference stays unverified when the server's offset does not match the practice zone", async () => {
    fake.upsert(aptRow({ AptDateTime: "2026-12-14 12:00:00 -08:00" }));
    // The practice says Eastern; the server's stamp says Pacific. Nothing can fail on the time alone.
    await pullOne(analyzer("America/New_York"));
    await scheduleTick(deps());
    clock.advance(40_000);
    await scheduleTick(deps());
    expect((await listChecks()).checks[0].reads[0].clock).toBe("offset_unverified");
    expect(verdictOf()).toBe("needs_review");
    const out = getOutcome(CALL)!.outcome;
    expect(out.kind === "report" && out.report.results.find((r) => r.contract === "booked_on_schedule")?.findings[0]).toMatchObject({ result: "unverified", gaps: ["schedule_zone_doubt"] });
  });

  it("serverClockFor is verified only for a found read whose server stamp offset is the practice zone's", () => {
    const base = { source: "opendental", readAtMs: DUE, recordId: REF, patientRef: "34", status: "Scheduled", active: true, startLocal: "2026-12-14 11:00:00", startOffsetMinutes: -480, createdAt: null, createdOffsetMinutes: null, changedAt: null, changedOffsetMinutes: null, note: "", op: 1, provNum: 3, lengthMinutes: 30, serverTimeMs: DUE } as const;
    expect(serverClockFor({ ...base, outcome: "found", serverOffsetMinutes: -480 }, "America/Los_Angeles")).toBe("offset_verified");
    expect(serverClockFor({ ...base, outcome: "found", serverOffsetMinutes: -480 }, "America/New_York")).toBe("offset_unverified");
    expect(serverClockFor({ ...base, outcome: "found", serverOffsetMinutes: null }, "America/Los_Angeles")).toBe("offset_unverified");
    expect(serverClockFor({ ...base, outcome: "found", serverTimeMs: null, serverOffsetMinutes: -480 }, "America/Los_Angeles")).toBe("offset_unverified");
    // Summer: Pacific is -07:00, so a -08:00 stamp in July is not Pacific's offset then.
    expect(serverClockFor({ ...base, outcome: "found", serverTimeMs: Date.UTC(2026, 6, 1), serverOffsetMinutes: -480 }, "America/Los_Angeles")).toBe("offset_unverified");
    expect(serverClockFor({ source: "opendental", readAtMs: DUE, outcome: "absent", recordId: REF }, "America/Los_Angeles")).toBe("offset_unverified");
  });
});

describe("the reads the engine gets", () => {
  const absent = (readAtMs: number) => ({
    kind: "schedule_read" as const,
    source: "opendental" as const,
    via: "by_id" as const,
    ref: REF,
    forSeq: 3,
    clock: "offset_unverified" as const,
    readAtMs,
    outcome: "absent" as const,
    reason: null,
    serverTimeMs: null,
    row: null,
    history: { status: "read" as const, events: 0, deletedAtMs: null },
  });
  const check = (reads: object[]): CheckFile =>
    ({ version: 1, callId: CALL, forSeq: 3, ref: REF, practiceTz: "America/Los_Angeles", callEndMs: END, settleMs: 60_000, visitDate: "2026-12-14", createdAtMs: END, state: "pending", reads, lastReadAtMs: null, absentSamples: [], morningAtMs: null, recheckUntilMs: null, retry: null, failures: 0, startLocal: null, moves: [], history: [] }) as CheckFile;

  it("holds back the latest read's history while it is the only sample of an absence", () => {
    const s = scheduleFor([check([absent(DUE + 1_000)])], DUE + 2_000);
    expect(s.reads).toHaveLength(1);
    expect(s.reads[0]).toMatchObject({ forSeq: 3, outcome: "absent", history: { status: "not_read" } });
  });

  it("lets the history stand once a second settled sample, 30 s or more later, agrees", () => {
    const s = scheduleFor([check([absent(DUE + 1_000), absent(DUE + 32_000)])], DUE + 33_000);
    expect(s.reads.map((r) => r.history.status)).toEqual(["read", "read"]);
  });

  it("does not count a sample that is under 30 s after the first", () => {
    const s = scheduleFor([check([absent(DUE + 1_000), absent(DUE + 20_000)])], DUE + 21_000);
    expect(s.reads.map((r) => r.history.status)).toEqual(["read", "not_read"]);
  });

  it("holds back the history of the latest read by time, not the last in the array, when a clock stepped back", () => {
    const failed = { ...absent(DUE + 10_000), outcome: "could_not_read" as const, reason: "network" as const, history: { status: "not_read" as const } };
    const s = scheduleFor([check([absent(DUE + 40_000), failed])], DUE + 50_000);
    // The engine judges the read made at DUE + 40 s as the latest: its single absence must not stand as "never made".
    expect(s.reads.map((r) => [r.readAtMs, r.history.status])).toEqual([[DUE + 10_000, "not_read"], [DUE + 40_000, "not_read"]]);
  });

  it("is judged as of the later of now and the newest read", () => {
    expect(scheduleFor([check([absent(DUE + 90_000)])], DUE).asOfMs).toBe(DUE + 90_000);
  });
});

describe("the call-back list", () => {
  it("puts a call that is being checked under Couldn't check yet, with a plain reason, and not among the call-backs", async () => {
    await pullOne();
    await scheduleTick(deps());
    const view = callbackView({ samples: [], own: pulledReports(), nowMs: clock.now(), checking: pulledChecking() });
    expect(view.rows).toEqual([]);
    expect(view.couldntCheck).toHaveLength(1);
    expect(view.couldntCheck[0].reason).toBe("Checking the schedule.");
    expect(view.counts).toMatchObject({ needCallback: 0, couldntCheck: 1 });
  });

  it("a call that was never made is a call-back once the second sample agrees", async () => {
    await pullOne();
    await scheduleTick(deps());
    clock.advance(40_000);
    await scheduleTick(deps());
    clock.advance(16_000);
    await scheduleTick(deps());
    clock.advance(31_000);
    await scheduleTick(deps());
    const view = callbackView({ samples: [], own: pulledReports(), nowMs: clock.now(), checking: pulledChecking() });
    expect(view.rows).toHaveLength(1);
    expect(view.couldntCheck).toEqual([]);
  });
});

/** Makes the settled check's next read due now, as the morning read is, and lets a tick make it. */
async function dueMorningRead() {
  const f = (await listChecks()).checks[0];
  await localCheckStore.save({ ...f, morningAtMs: clock.now() });
  clock.advance(16_000);
}

describe("later reads never change the call's verdict", () => {
  it("Passed stays Passed when the morning read finds the visit moved", async () => {
    fake.upsert(aptRow());
    await pullOne();
    await scheduleTick(deps());
    clock.advance(40_000);
    await scheduleTick(deps());
    expect(verdictOf()).toBe("passed");
    fake.upsert(aptRow({ AptDateTime: "2026-12-14 12:00:00 -08:00" }));
    await dueMorningRead();
    await scheduleTick(deps());
    const f = (await listChecks()).checks[0];
    expect(f.reads).toHaveLength(2);
    expect(f.reads[1].row?.startLocal).toBe("2026-12-14 12:00:00");
    expect(verdictOf()).toBe("passed");
  });

  it("Passed stays Passed when the morning read fails", async () => {
    fake.upsert(aptRow());
    await pullOne();
    await scheduleTick(deps());
    clock.advance(40_000);
    await scheduleTick(deps());
    fake.setOfficeOffline(true);
    await dueMorningRead();
    await scheduleTick(deps());
    expect((await listChecks()).checks[0].reads.at(-1)?.outcome).toBe("could_not_read");
    expect(verdictOf()).toBe("passed");
  });

  it("Failed stays Failed when a later recheck finds the booking", async () => {
    const pullId = await pullOne();
    await scheduleTick(deps());
    clock.advance(40_000);
    await scheduleTick(deps());
    clock.advance(16_000);
    await scheduleTick(deps());
    clock.advance(31_000);
    await scheduleTick(deps());
    expect(verdictOf()).toBe("failed");
    fake.upsert(aptRow());
    clock.advance(61 * 60_000);
    await scheduleTick(deps());
    expect((await listChecks()).checks[0].state).toBe("closed_fixed");
    expect(verdictOf()).toBe("failed");
    expect(row(pullId)).toMatchObject({ verdict: "failed" });
  });
});

describe("the first pass, a re-pull and a retry", () => {
  it("a booking call is Checking from the pull, before any tick", async () => {
    fake.upsert(aptRow());
    const pullId = await pullOne();
    expect(row(pullId)).toMatchObject({ state: "report", checking: true });
    expect(pulledChecking().has(CALL)).toBe(true);
  });

  it("a re-pull and a retry keep the settled verdict, judged at once from the stored checks", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "1");
    fake.upsert(aptRow());
    await pullOne();
    await scheduleTick(deps());
    clock.advance(40_000);
    await scheduleTick(deps());
    expect(verdictOf()).toBe("passed");
    const again = await pullOne();
    expect(row(again)).toMatchObject({ state: "report", verdict: "passed" });
    expect(row(again).checking).toBeUndefined();
    await retryCall(CALL, retellTune);
    expect(verdictOf()).toBe("passed");
    expect(row(again)).toMatchObject({ verdict: "passed" });
  });
});

describe("a booking with no known call end", () => {
  it("is not Checking, because no check will be made for it, and keeps its first-pass verdict", async () => {
    const noEnd = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const rec = { ...record(), duration_ms: undefined, end_timestamp: undefined } as Record<string, unknown>;
      if (url.pathname === "/v3/list-calls") return json({ items: [{ call_id: CALL, call_status: "ended", start_timestamp: START, agent_id: "agent_demo" }], has_more: false });
      return json(rec);
    }) as typeof fetch;
    const noEndAnalyze: Analyze = (raw, schedule) => {
      const r = { ...(raw as Record<string, unknown>) };
      delete (r as { call_fields?: unknown }).call_fields;
      return analyzer()(r, schedule);
    };
    const id = startPull({ n: 1, analyze: noEndAnalyze, ...retellTune, fetch: noEnd });
    await whenSettled(id);
    const out = getOutcome(CALL)!.outcome;
    expect(out.kind).toBe("report");
    if (out.kind === "report") expect(out.report.evidence.callFields.duration_ms).toBeUndefined();
    expect(row(id).checking).toBeUndefined();
    expect(pulledChecking().has(CALL)).toBe(false);
    expect(hasRawForTests(CALL)).toBe(false);
    await scheduleTick(deps());
    expect((await listChecks()).checks).toEqual([]);
  });
});

describe("a stale second pass", () => {
  it("is dropped when a newer commit landed while it waited for the raw record", async () => {
    const pullId = await pullOne();
    dropRawForTests(CALL);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const slow = (async (input: RequestInfo | URL) => {
      await gate;
      return retellFetch(input);
    }) as typeof fetch;
    const input = { schedule: { reads: [], asOfMs: clock.now() }, checking: false, signature: "old" };
    const older = rejudge(CALL, input, { ...retellTune, fetch: slow });
    await new Promise((r) => setImmediate(r));
    // A newer first pass lands (a Retry): the older second pass must not overwrite it.
    await retryCall(CALL, retellTune);
    const newer = getOutcome(CALL)!.outcome;
    expect(row(pullId).checking).toBe(true);
    release();
    expect(await older).toBeNull();
    expect(getOutcome(CALL)!.outcome).toBe(newer);
    expect(row(pullId).checking).toBe(true);
  });
});

describe("the report page's second read", () => {
  it("reads the report again once the call is no longer being checked", async () => {
    const reads: string[] = [];
    const read = async (id: string) => {
      reads.push(id);
      return reads.length === 1 ? "first pass" : "settled";
    };
    await read(CALL);
    const out = await reportAfterChecking(CALL, read, async () => null);
    expect(out).toEqual({ checking: null, fresh: "settled" });
    expect(reads).toHaveLength(2);
  });

  it("does not read the report again while the call is being checked", async () => {
    const read = vi.fn(async () => "x");
    const out = await reportAfterChecking(CALL, read, async () => ({ dueInSec: 5 }));
    expect(out).toEqual({ checking: { dueInSec: 5 } });
    expect(read).not.toHaveBeenCalled();
  });
});

describe("Open Dental keys removed", () => {
  it("a call that was Checking reads Couldn't check, not connected, and is no call-back", async () => {
    const pullId = await pullOne();
    expect(row(pullId).checking).toBe(true);
    const out = await scheduleTick(deps({ keys: async () => Promise.reject(new Error("keys_missing")) }));
    expect(out).toMatchObject({ ran: true, reads: null });
    expect(pulledChecking().has(CALL)).toBe(false);
    expect(row(pullId)).toMatchObject({ state: "report" });
    expect(row(pullId).checking).toBeUndefined();
    expect(verdictOf()).toBe("needs_review");
    const view = callbackView({ samples: [], own: pulledReports(), nowMs: clock.now(), checking: pulledChecking(), notConnected: pulledNotConnected() });
    expect(view.rows).toEqual([]);
    expect(view.couldntCheck[0].reason).toBe("Open Dental isn't connected.");
  });
});

describe("the raw record", () => {
  it("is kept in memory for a booking call, and gone on Disconnect", async () => {
    await pullOne();
    expect(hasRawForTests(CALL)).toBe(true);
    clearPulls();
    expect(hasRawForTests(CALL)).toBe(false);
    expect(getOutcome(CALL)).toBeNull();
  });

  it("is not kept for a call that made no booking", async () => {
    const plain = (raw: unknown, schedule?: Parameters<Analyze>[1]) => analyzer()(raw, schedule);
    const noBooking = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/v3/list-calls") return json({ items: [{ call_id: "call_plain", call_status: "ended", start_timestamp: START, duration_ms: 5000, agent_id: "agent_demo" }], has_more: false });
      return json({ call_id: "call_plain", call_status: "ended", transcript: "Agent: hello", start_timestamp: START, duration_ms: 5000, agent_id: "agent_demo" });
    }) as typeof fetch;
    const id = startPull({ n: 1, analyze: plain, ...retellTune, fetch: noBooking });
    await whenSettled(id);
    expect(hasRawForTests("call_plain")).toBe(false);
  });

  it("is fetched once more when it was evicted, and kept for the next pass", async () => {
    fake.upsert(aptRow());
    await pullOne();
    expect(retellGets).toBe(1);
    dropRawForTests(CALL);
    const refetching = deps({ judge: (callId, input) => rejudge(callId, input, retellTune) });
    await scheduleTick(refetching);
    expect(retellGets).toBe(2);
    expect(hasRawForTests(CALL)).toBe(true);
    // The check read changes the call again; no second fetch.
    clock.advance(40_000);
    await scheduleTick(refetching);
    expect(retellGets).toBe(2);
    expect(verdictOf()).toBe("passed");
  });

  it("a failed refetch leaves the call as it was and waits before asking again", async () => {
    await pullOne();
    dropRawForTests(CALL);
    const failing = (async () => new Response("no", { status: 500 })) as typeof fetch;
    const input = { schedule: { reads: [], asOfMs: clock.now() }, checking: true, signature: "x" };
    const before = getOutcome(CALL)!.outcome;
    expect(await rejudge(CALL, input, { key: RETELL_KEY, fetch: failing, baseURL: "http://stub.test", sleep: async () => undefined, jitter: () => 0, now: clock.now })).toBeNull();
    expect(getOutcome(CALL)!.outcome).toBe(before);
    const gets = retellGets;
    expect(await rejudge(CALL, { ...input, signature: "y" }, { ...retellTune, now: clock.now })).toBeNull();
    expect(retellGets).toBe(gets);
  });

  it("never writes a raw record or a report to disk", async () => {
    fake.upsert(aptRow());
    await pullOne();
    await scheduleTick(deps());
    clock.advance(40_000);
    await scheduleTick(deps());
    // The doctors' list holds the practice's doctors, not the call; every other file must hold nothing of the call.
    const files = fs.readdirSync(path.join(root, "home"), { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name !== "providers.json");
    for (const f of files) {
      // A check holds a copy of the practice's doctors (not the call): leave that out, check the rest.
      const text = fs.readFileSync(path.join(f.parentPath, f.name), "utf8").replace(/"providersAtSettle":\s*\{[\s\S]*?\n  \}/, "");
      for (const word of ["Jordan", "Ellis", "Priya", "1985", "booked for", "transcript"]) expect(text).not.toContain(word);
    }
  });
});

describe("the practice's providers (rule 14a)", () => {
  const finding = () => {
    const out = getOutcome(CALL)!.outcome;
    return out.kind === "report" ? out.report.results.find((r) => r.contract === "booked_on_schedule")?.findings[0] : undefined;
  };
  /** A provider store that never keeps anything: the list is never known. */
  const noList = { load: async () => null, save: async () => undefined };
  const settle = async (over: TickDeps = {}) => {
    await scheduleTick(deps(over));
    clock.advance(40_000);
    await scheduleTick(deps(over));
  };

  it("Failed when the agent named one doctor and the row has another, the list read before settle", async () => {
    fake.upsert(aptRow({ ProvNum: 4 }));
    await pullOne();
    await settle();
    expect(verdictOf()).toBe("failed");
    expect(finding()).toMatchObject({ result: "violated" });
    const text = JSON.stringify(finding());
    expect(text).toContain("Nair");
    expect(text).toContain("Osei");
  });

  it("Passed when the doctor named is the row's", async () => {
    fake.upsert(aptRow({ ProvNum: 3 }));
    await pullOne();
    await settle();
    expect(verdictOf()).toBe("passed");
  });

  it("reads unverified, never Passed, when no list was held at settle, and a list that arrives later changes nothing", async () => {
    fake.upsert(aptRow({ ProvNum: 4 }));
    await pullOne();
    await settle({ providers: noList });
    // The check is tracked, so a missing copy means the doctor was never compared: Couldn't check, not Passed.
    expect(verdictOf()).toBe("needs_review");
    expect(finding()).toMatchObject({ result: "unverified" });
    // The list is stored now, after the settle. A tick and a second pass leave the verdict as it was.
    clock.advance(1_000);
    await saveProviders(nextStored(null, { v: 1, status: "read", list: [{ id: "3", names: ["Dr. Nair", "Priya Nair"] }, { id: "4", names: ["Dr. Osei"] }] }, clock.now()));
    clock.advance(20_000);
    await scheduleTick(deps());
    await rejudgeStored([CALL], clock.now());
    expect(verdictOf()).toBe("needs_review");
    const f = (await listChecks()).checks[0];
    expect(scheduleFor([f], clock.now(), await loadProviders()).providers).toMatchObject({ status: "not_read" });
  });

  it("judges again with the list once a snapshot that was missing at the first pass is saved on the check", async () => {
    fake.upsert(aptRow({ ProvNum: 4 }));
    await pullOne();
    await settle({ providers: noList });
    expect(verdictOf()).toBe("needs_review");
    const f = (await listChecks()).checks[0];
    expect(f.providersAtSettle).toBeUndefined();
    await localCheckStore.save({ ...f, providersAtSettle: { v: 1, status: "read", list: [{ id: "3", names: ["Dr. Nair", "Priya Nair"] }, { id: "4", names: ["Dr. Osei"] }] } });
    await rejudgeStored([CALL], clock.now());
    expect(verdictOf()).toBe("failed");
  });

  it("is unverified, not Failed, when the list could not be read before settle", async () => {
    fake.upsert(aptRow({ ProvNum: 4 }));
    fake.script("network", "network");
    await pullOne();
    await settle();
    expect(verdictOf()).toBe("needs_review");
    expect(finding()).toMatchObject({ result: "unverified" });
    expect(JSON.stringify(finding())).toContain("schedule_provider_unknown");
    expect((await loadProviders())?.result.status).toBe("could_not_read");
  });
});

describe("a settled call never follows the provider file", () => {
  const read = (...rows: [string, string][]): ScheduleProviders => ({ v: 1, status: "read", list: rows.map(([id, name]) => ({ id, names: [name, `${name} X`] })) });
  const failedRead: ScheduleProviders = { v: 1, status: "could_not_read", reason: "network" };
  const providersFile = () => path.join(root, "home", "checks", "providers.json");
  const keep = async (result: ScheduleProviders) => saveProviders(nextStored(await loadProviders(), result, clock.now(), null));

  /** Things that can happen to the file after a call settled. Each one would change the verdict if the call still read it. */
  const later: [string, () => Promise<void>][] = [
    ["a good list after a failed one", () => keep(read(["3", "Dr. Nair"], ["4", "Dr. Nair"]))],
    ["a changed list (the row's doctor is now called Nair)", () => keep(read(["3", "Dr. Nair"], ["4", "Dr. Nair"]))],
    ["a reordered list", () => keep(read(["4", "Dr. Osei"], ["3", "Dr. Nair"]))],
    ["a failed read", () => keep(failedRead)],
    ["two failed reads", async () => (await keep(failedRead), await keep(failedRead))],
    ["a corrupt file", async () => fs.writeFileSync(providersFile(), "{oops", { mode: 0o600 })],
    ["a missing file (Disconnect, then reconnect)", () => forgetProviders()],
  ];

  /** A later read that changes the signature, so the call is judged again. */
  async function judgedAgain() {
    await dueMorningRead();
    await scheduleTick(deps());
  }

  it.each(later)("Failed stays Failed after %s", async (_name, change) => {
    fake.upsert(aptRow({ ProvNum: 4 }));
    await pullOne();
    await scheduleTick(deps());
    clock.advance(40_000);
    await scheduleTick(deps());
    expect(verdictOf()).toBe("failed");
    await change();
    await judgedAgain();
    expect((await listChecks()).checks[0].reads).toHaveLength(2);
    expect(verdictOf()).toBe("failed");
  });

  it.each(later)("Couldn't check stays Couldn't check after %s", async (_name, change) => {
    fake.upsert(aptRow({ ProvNum: 4 }));
    fake.script("network", "network");
    await pullOne();
    await scheduleTick(deps());
    clock.advance(40_000);
    await scheduleTick(deps());
    expect(verdictOf()).toBe("needs_review");
    await change();
    await judgedAgain();
    expect((await listChecks()).checks[0].reads).toHaveLength(2);
    expect(verdictOf()).toBe("needs_review");
  });

  it("a call whose last booking gave up is frozen at that moment", async () => {
    fake.upsert(aptRow({ ProvNum: 4 }));
    fake.setOfficeOffline(true);
    await pullOne();
    await scheduleTick(deps());
    clock.advance(40_000);
    for (let i = 0; i < 9; i++) {
      await scheduleTick(deps());
      clock.advance(16 * 60_000);
    }
    const f = (await listChecks()).checks[0];
    expect(f.state).toBe("read_failed");
    expect(f.retry).toBeNull();
    expect(f.providersAtSettle).toMatchObject({ status: "could_not_read" });
    expect(verdictOf()).toBe("needs_review");
    // The list changes readable later and a later read changes the signature: still Couldn't check.
    fake.setOfficeOffline(false);
    await keep(read(["3", "Dr. Nair"], ["4", "Dr. Nair"]));
    await localCheckStore.save({ ...f, morningAtMs: clock.now() });
    clock.advance(16_000);
    await scheduleTick(deps());
    expect(verdictOf()).toBe("needs_review");
  });
});

describe("providersForCall for a stopped call", () => {
  const stopped = (over: Partial<CheckFile> = {}): CheckFile => ({
    ...newCheck({ callId: CALL, forSeq: 1, ref: REF, practiceTz: "America/Los_Angeles", callEndMs: END, settleMs: 60_000, visitDate: "2026-12-14", nowMs: START }),
    state: "on_schedule",
    lastReadAtMs: DUE,
    ...over,
  });
  const LIST: ScheduleProviders = { v: 1, status: "read", list: [{ id: "2", names: ["Dr. Nair"] }] };

  it("gives a tracked check that has no copy a list that was not read, so rule 14a is unverified and never skipped", () => {
    expect(providersForCall([stopped({ providersTracked: true })], null)).toEqual({ v: 1, status: "not_read" });
  });

  it("keeps the copy a tracked check has", () => {
    expect(providersForCall([stopped({ providersTracked: true, providersAtSettle: LIST })], null)).toEqual(LIST);
  });

  it("leaves a check from before the copy existed with no list, as before", () => {
    expect(providersForCall([stopped()], null)).toBeUndefined();
  });

  it("loads a file made before the flag existed", async () => {
    const { CheckFileSchema } = await import("@/schedule/check-file");
    const old = JSON.parse(JSON.stringify(stopped()));
    delete old.providersTracked;
    expect(CheckFileSchema.parse(old).providersTracked).toBeUndefined();
  });
});

describe("a booking whose check file cannot be used", () => {
  it("reads Couldn't check after one tick when the save throws, never Checking for good", async () => {
    const pullId = await pullOne();
    expect(row(pullId).checking).toBe(true);
    const broken = { list: localCheckStore.list, save: async () => Promise.reject(new Error("disk full")) };
    await scheduleTick(deps({ store: broken }));
    expect(pulledChecking().has(CALL)).toBe(false);
    expect(row(pullId)).toMatchObject({ state: "report", verdict: "needs_review" });
    expect(row(pullId).checking).toBeUndefined();
  });

  it("reads Couldn't check after one tick when the file is corrupt", async () => {
    const pullId = await pullOne();
    fs.mkdirSync(path.join(root, "home", "checks"), { recursive: true, mode: 0o700 });
    const seen: CheckFile[] = [];
    await enrollChecks({ list: async () => ({ checks: [], problems: [] }), save: async (f) => void seen.push(f) }, pulledReports(), clock.now());
    fs.writeFileSync(path.join(root, "home", "checks", fileNameFor(CALL, seen[0].forSeq)), "{ not json", { mode: 0o600 });
    await scheduleTick(deps());
    expect(pulledChecking().has(CALL)).toBe(false);
    expect(row(pullId)).toMatchObject({ state: "report", verdict: "needs_review" });
    expect(row(pullId).checking).toBeUndefined();
  });
});

describe("a lost check file", () => {
  it("keeps a settled verdict, and makes no new read", async () => {
    fake.upsert(aptRow());
    await pullOne();
    await scheduleTick(deps());
    clock.advance(40_000);
    await scheduleTick(deps());
    expect(verdictOf()).toBe("passed");
    // The visit moved after the call; a fresh first read would now see it.
    fs.unlinkSync(path.join(root, "home", "checks", fileNameFor(CALL, (await listChecks()).checks[0].forSeq)));
    fake.upsert(aptRow({ AptDateTime: "2026-12-15 11:00:00 -08:00" }));
    const readsBefore = fake.requests.length;
    clock.advance(20_000);
    const out = await scheduleTick(deps());
    expect(out).toMatchObject({ ran: true, enrolled: { enrolled: 0 } });
    expect(verdictOf()).toBe("passed");
    expect(fake.requests.length).toBe(readsBefore);
    expect((await listChecks()).checks).toHaveLength(0);
  });
});

describe("two second passes at once", () => {
  it("run one after another, each listing the files when it starts", async () => {
    const mk = (callId: string): CheckFile => ({ ...newCheck({ callId, forSeq: 1, ref: REF, practiceTz: "America/Los_Angeles", callEndMs: END, settleMs: 60_000, visitDate: "2026-12-14", nowMs: START }), state: "on_schedule", lastReadAtMs: DUE });
    let lists = 0;
    const store = { list: async () => (lists++, { checks: [mk("call_a"), mk("call_b")], problems: [] }), save: async () => undefined };
    let running = 0;
    let most = 0;
    const events: string[] = [];
    const judge = async (id: string) => {
      running += 1;
      most = Math.max(most, running);
      events.push(`start ${lists} ${id}`);
      await new Promise((r) => setTimeout(r, 15));
      running -= 1;
    };
    const [one, two] = await Promise.all([rejudgeChecked(store, DUE, judge, { keysStamp: null }), rejudgeChecked(store, DUE, judge, { keysStamp: null })]);
    expect([one, two]).toEqual([2, 2]);
    expect(most).toBe(1);
    // The second pass listed after the first had finished: its judgments saw the second listing.
    expect(events.map((e) => e.split(" ")[1])).toEqual(["1", "1", "2", "2"]);
  });

  it("keeps going after a pass whose judge throws, and never throws itself", async () => {
    const store = { list: async () => Promise.reject(new Error("unreadable")), save: async () => undefined };
    await expect(rejudgeChecked(store, DUE, async () => undefined, { keysStamp: null })).resolves.toBe(0);
    await expect(rejudgeChecked(store, DUE, async () => undefined, { keysStamp: null })).resolves.toBe(0);
  });
});

describe("a call that a pull settles while a tick is running", () => {
  it("is enrolled and read on the next tick, never stuck at Couldn't check", async () => {
    fake.upsert(aptRow());
    const pullId = await pullOne();
    // The tick began before the pull settled this call: its snapshot of the pulled reports does not hold it.
    await scheduleTick(deps({ reports: () => [] }));
    expect(pulledChecking().has(CALL)).toBe(true);
    expect(row(pullId)).toMatchObject({ checking: true });
    expect((await listChecks()).checks).toHaveLength(0);
    // The next tick sees it, files it, and reads it once it has settled.
    clock.advance(16_000);
    await scheduleTick(deps());
    expect((await listChecks()).checks).toHaveLength(1);
    clock.advance(40_000);
    await scheduleTick(deps());
    expect(verdictOf()).toBe("passed");
    expect(row(pullId)).toMatchObject({ verdict: "passed" });
  });

  it("is not counted as settled when it was judged with no check file", async () => {
    const { pulledSettled } = await import("@/pull/pull");
    await pullOne();
    const broken = { list: localCheckStore.list, save: async () => Promise.reject(new Error("disk full")) };
    await scheduleTick(deps({ store: broken }));
    expect(pulledChecking().has(CALL)).toBe(false);
    expect(pulledSettled().has(CALL)).toBe(false);
  });
});

describe("a save that fails once", () => {
  it("is retried on the next tick and ends with a real verdict", async () => {
    fake.upsert(aptRow());
    const pullId = await pullOne();
    let fails = 1;
    const flaky = { list: localCheckStore.list, save: async (f: CheckFile) => (fails-- > 0 ? Promise.reject(new Error("disk busy")) : localCheckStore.save(f)) };
    await scheduleTick(deps({ store: flaky }));
    expect(row(pullId)).toMatchObject({ verdict: "needs_review" });
    expect((await listChecks()).checks).toHaveLength(0);
    clock.advance(16_000);
    await scheduleTick(deps({ store: flaky }));
    expect((await listChecks()).checks).toHaveLength(1);
    clock.advance(40_000);
    await scheduleTick(deps({ store: flaky }));
    expect(verdictOf()).toBe("passed");
    expect(row(pullId)).toMatchObject({ verdict: "passed" });
  });
});

describe("a reset shared test database", () => {
  async function ghostCall() {
    await pullOne();
    await scheduleTick(deps());
    clock.advance(40_000);
    await scheduleTick(deps());
    clock.advance(16_000);
    await scheduleTick(deps());
    clock.advance(31_000);
    await scheduleTick(deps());
    expect((await listChecks()).checks[0].state).toBe("ghost");
    expect(verdictOf()).toBe("failed");
  }
  /** A later call's booking that was seen on the schedule, as its check file holds it. */
  const laterBooking = (ref: string): CheckFile => {
    const base = newCheck({ callId: "call_later", forSeq: 1, ref, practiceTz: "America/Los_Angeles", callEndMs: END + 3_600_000, settleMs: 60_000, visitDate: null, nowMs: END + 3_600_000 });
    const found = {
      kind: "schedule_read" as const,
      source: "opendental" as const,
      via: "by_id" as const,
      ref,
      forSeq: 1,
      clock: "offset_unverified" as const,
      readAtMs: END + 3_700_000,
      outcome: "found" as const,
      reason: null,
      serverTimeMs: null,
      row: { id: ref, patientRef: "9", status: "Scheduled", active: true, startLocal: null, startOffsetMinutes: null, createdAtMs: null, createdOffsetMinutes: null, changedAtMs: null, changedOffsetMinutes: null, providerId: null, operatory: null },
      history: { status: "not_read" as const },
    };
    return { ...base, state: "on_schedule", reads: [found], lastReadAtMs: found.readAtMs };
  };

  it("reads Couldn't check, never Failed, once a later booking holds a lower number than the missing one", async () => {
    await ghostCall();
    await localCheckStore.save(laterBooking("63"));
    await rejudgeStored([CALL], clock.now());
    expect(verdictOf()).toBe("needs_review");
    const out = getOutcome(CALL)?.outcome;
    const finding = out?.kind === "report" ? out.report.results.flatMap((r) => r.findings).find((f) => f.gaps.includes("schedule_reset")) : undefined;
    expect(finding?.text).toContain("the schedule was reset after this call, so Overhear can't tell");
  });

  it("still reads Failed when the later booking holds a higher number: a real clinic", async () => {
    await ghostCall();
    await localCheckStore.save(laterBooking("9000"));
    await rejudgeStored([CALL], clock.now());
    expect(verdictOf()).toBe("failed");
  });

  it("ignores a later booking read under other Open Dental keys: its numbers come from another database", () => {
    const own = [{ ...laterBooking("5001"), readKeys: "A" }];
    const later = (keys?: string) => ({ ...laterBooking("63"), callId: "call_next", callEndMs: own[0].callEndMs + 1, ...(keys ? { readKeys: keys } : {}) });
    expect(laterRecordIdsFor(own, [...own, later("B")])).toEqual([]);
    expect(laterRecordIdsFor(own, [...own, later("A")])).toEqual(["63"]);
  });

  it("only a booking of a later call that was seen on the schedule counts", () => {
    const own = [laterBooking("5001")];
    const earlier = { ...laterBooking("63"), callId: "call_earlier", callEndMs: own[0].callEndMs - 1 };
    const unseen = { ...laterBooking("64"), callId: "call_unseen", callEndMs: own[0].callEndMs + 5, reads: [] };
    const later = { ...laterBooking("63"), callId: "call_next", callEndMs: own[0].callEndMs + 1 };
    expect(laterRecordIdsFor(own, [...own, earlier, unseen])).toEqual([]);
    expect(laterRecordIdsFor(own, [...own, earlier, unseen, later])).toEqual(["63"]);
    expect(scheduleFor(own, 0, null, ["63"]).laterRecordIds).toEqual(["63"]);
    expect(scheduleFor(own, 0).laterRecordIds).toBeUndefined();
  });
});
