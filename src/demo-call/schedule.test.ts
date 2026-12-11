// OVE-117: the hosted demo reads the practice schedule after a call, when the browser polls. These tests run the real
// store, the real engine and a real (in-memory) database against the fakes for Open Dental. Nothing touches the network.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb } from "@/db/testing";
import { providers as providersTable, scheduleReads } from "@/db/schema";
import { appointmentRow, createFakeOpenDental, providerRow, type FakeOpenDental } from "@/schedule/opendental/fake";
import { createOpenDentalReader, resetGatesForTests } from "@/schedule/opendental/client";
import { ev, type ItemSpec } from "@/engine/testing/build";
import { toRetell } from "@/engine/testing/retell";

vi.mock("@/lib/env", async (original) => ({ ...(await original<object>()), env: { RETELL_API_KEY: "key_test_secret", RETELL_AGENT_ID: "agent_demo" } }));
// The Open Dental preset (OVE-116) is date gated and a PR of its own. Until it is on the branch, give the demo preset the same
// schedule policy for every call here. When the preset is there already, this changes nothing.
vi.mock("@/engine/policy", async (original) => {
  const real = await original<typeof import("@/engine/policy")>();
  return {
    ...real,
    policyFor: (...args: Parameters<typeof real.policyFor>) => {
      const out = real.policyFor(...args);
      if (out.source !== "preset") return out;
      const policy = structuredClone(out.policy);
      policy.packs = ["practice_schedule"];
      policy.tools.book_appointment.recordId = "result.appointmentId";
      policy.schedule = { source: "opendental", practiceTz: "America/Los_Angeles", settleMs: 60_000, startFields: ["date", "time"] };
      return { ...out, policy };
    },
  };
});

import { cachedDemoReport, demoCallResult, demoCallWaiting, SCHEDULE_WAIT_MAX_MS, MIN_ASK_MS, resetDemoCalls } from "./store";
import { MAX_SETTLED_ATTEMPTS, MIN_READ_GAP_MS, OD_WALL_TZ, PROVIDERS_TTL_MS, resetProvidersCacheForTests, type HostedScheduleReader } from "./schedule";
import { purge } from "@/demo/ensure";

it("keeps its copy of the writer's wall-clock zone equal to the writer's", async () => {
  const { OD_WALL_TZ: writers } = await import("@/clinic/opendental-writer");
  expect(OD_WALL_TZ).toBe(writers);
});

// Monday 14 December 2026, 07:00 Pacific. The call lasts one minute and the policy settles for one minute.
const START = Date.UTC(2026, 11, 14, 15, 0, 0);
const END = START + 60_000;
const DUE = END + 60_000;
const CALL = "call_sched";
const REF = "5001";

const tool = (id: string, name: string, args: Record<string, unknown>, payload: unknown): ItemSpec[] => [
  { kind: "tool_call", id, name, args },
  { kind: "tool_result", id, ok: null, platformOk: true, payload },
];
// The slot is 19:00Z: 2 PM Eastern, which the agent speaks, and 11:00 Pacific, which the schedule shows.
const record = (said = "You're booked for Monday, December 14 at 2 PM with Dr. Priya Nair.") => ({
  ...(toRetell(
    ev(
      [
        ...tool("tc_1", "check_availability", {}, { slots: [{ id: "s-1", providerId: "p-1", providerName: "Dr. Priya Nair", status: "open", startsAt: "2026-12-14T19:00:00.000Z" }] }),
        ...tool("tc_2", "verify_patient", { name: "Jordan Ellis", dob: "1985-03-14" }, { verified: true, patientId: "pt-1", patientName: "Jordan Ellis" }),
        ...tool("tc_3", "book_appointment", { slotId: "s-1", patientId: "pt-1" }, { ok: true, appointmentId: Number(REF) }),
        { kind: "turn", role: "agent", text: said, startSec: 30, interrupted: null },
      ],
      { callId: CALL, callStartMs: START, callFields: { duration_ms: 60_000 } },
    ),
  ) as object),
  agent_id: "agent_demo",
});

let clock = DUE + 1_000;
let od: FakeOpenDental;
let ctx: Awaited<ReturnType<typeof createTestDb>>;
let readerCalls = 0;
let noHistory = false;

/** The real Open Dental reader on the in-memory Open Dental, on the test's clock. With noHistory it has no readHistory, as a reader of another system might not. */
const reader = async (): Promise<HostedScheduleReader> => {
  readerCalls += 1;
  const real = createOpenDentalReader({
    keys: { developerKey: "dev", customerKey: "cust" },
    fetch: od.fetch,
    now: () => clock,
    sleep: async () => {},
    minGapMs: 0,
    maxAttempts: 1,
  });
  if (!noHistory) return real;
  const { readHistory, ...without } = real;
  void readHistory;
  return without;
};

const poll = (extra: { scheduleReader?: () => Promise<HostedScheduleReader>; backend?: "local" | "opendental"; raw?: unknown; providerSource?: "demo_clinic" | "reader" } = {}) =>
  demoCallResult(CALL, {
    now: () => clock,
    getCall: async () => extra.raw ?? record(),
    db: ctx.db,
    backend: extra.backend ?? "opendental",
    scheduleReader: extra.scheduleReader ?? reader,
    ...(extra.providerSource ? { providerSource: extra.providerSource } : {}),
  });
const after = (ms: number) => {
  clock += ms;
};
const requestsForProviders = () => od.requests.filter((r) => r.url.includes("/providers?Offset=0")).length;
const requestsForRow = () => od.requests.filter((r) => r.url.includes("/appointments/")).length;
const stored = () => ctx.db.select().from(scheduleReads);
const verdict = (id = "booked_on_schedule") => cachedDemoReport(CALL, clock)?.results.find((r) => r.contract === id)?.result;
// Entered 30 seconds into the call (07:00:30 Pacific), as the booking tool did it.
const found = (over: Record<string, unknown> = {}) =>
  od.upsert(appointmentRow(Number(REF), { ProvNum: 3, AptDateTime: "2026-12-14 11:00:00 -08:00", SecDateTEntry: "2026-12-14 07:00:30 -08:00", DateTStamp: "2026-12-14 07:00:30 -08:00", ...over }));

beforeAll(async () => {
  ctx = await createTestDb();
});
afterAll(() => ctx.close());
beforeEach(async () => {
  clock = DUE + 1_000;
  readerCalls = 0;
  noHistory = false;
  od = createFakeOpenDental({ now: () => clock });
  // The practice's doctors, as the record's agent names one: Dr. Priya Nair is provider 3.
  od.setProviders([providerRow(1, { FName: "Amara", LName: "Osei", Abbr: "DOC1" }), providerRow(3, { FName: "Priya", LName: "Nair", Abbr: "DOC2" })]);
  resetProvidersCacheForTests();
  resetDemoCalls();
  resetGatesForTests();
  await ctx.db.delete(scheduleReads);
  // The demo clinic's own doctors: made-up names on Open Dental ProvNums. Dr. Osei and Dr. Torres share ProvNum 1.
  await ctx.db.delete(providersTable);
  await ctx.db.insert(providersTable).values([
    { name: "Dr. Amara Osei", specialty: "Family Medicine", odProvNum: 1, odOp: 1 },
    { name: "Dr. Priya Nair", specialty: "Pediatrics", odProvNum: 3, odOp: 2 },
    { name: "Dr. Miguel Torres", specialty: "Internal Medicine", odProvNum: 1, odOp: 3 },
  ]);
});

describe("the read is due only after the call ends and the booking has settled", () => {
  it("not due: no read, no row, and the answer says how many seconds are left", async () => {
    found();
    clock = DUE - 5_000;
    const answer = await poll();
    expect(answer).toMatchObject({ ok: true, result: { status: "ready", scheduleReads: [{ ref: REF, dueInSec: 5 }], booking: "Monday, December 14 at 2:00 PM with Dr. Priya Nair" } });
    expect(readerCalls).toBe(0);
    expect(await stored()).toHaveLength(0);
    // The call is judged now, with nothing read: it is not called passed or failed on the schedule.
    expect(verdict()).toBe("unverified");
  });

  it("the report page's view of the wait: seconds left now, the booking, and none after five minutes of waiting", async () => {
    found();
    clock = DUE - 5_000;
    await poll();
    expect(demoCallWaiting(CALL, clock)).toEqual({ dueInSec: 5, booking: "Monday, December 14 at 2:00 PM with Dr. Priya Nair" });
    expect(demoCallWaiting(CALL, clock + 2_000)?.dueInSec).toBe(3);
    expect(demoCallWaiting(CALL, clock + SCHEDULE_WAIT_MAX_MS + 1_000)).toBeUndefined();
    expect(demoCallWaiting("call_other", clock)).toBeUndefined();
    // Once the read is in, nothing waits.
    clock = DUE + 1_000;
    await poll();
    expect(demoCallWaiting(CALL, clock)).toBeUndefined();
  });

  it("due: one read, stored with the verified clock, and the booking is found on the schedule", async () => {
    found();
    const answer = await poll();
    expect(answer).toMatchObject({ ok: true, result: { status: "ready" } });
    expect(answer.ok && "scheduleReads" in answer.result).toBe(false);
    // Nothing is waiting, so the card shows the verdict and needs no booking line.
    expect(answer.ok && "booking" in answer.result).toBe(false);
    expect(requestsForRow()).toBe(1);
    const rows = await stored();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ callId: CALL, ref: REF, forSeq: 6 });
    expect(rows[0].item).toMatchObject({ kind: "schedule_read", via: "by_id", ref: REF, outcome: "found", clock: "offset_verified", history: { status: "not_read" } });
    expect(JSON.stringify(rows[0].item)).not.toContain("overhear-demo");
    expect(verdict()).toBe("passed");
  });

  it("is judged as of the poll, so a booking read before it settled is not trusted", async () => {
    found();
    clock = DUE - 1_000;
    await poll();
    expect(await stored()).toHaveLength(0);
    expect(verdict()).not.toBe("passed");
  });
});

describe("a read that fails", () => {
  it("is stored as could_not_read and never thrown to the client", async () => {
    found();
    od.setOfficeOffline(true);
    const answer = await poll();
    expect(answer).toMatchObject({ ok: true, result: { status: "ready", scheduleReads: [{ ref: REF, dueInSec: MIN_READ_GAP_MS / 1000 }] } });
    const rows = await stored();
    expect(rows).toHaveLength(1);
    expect(rows[0].item).toMatchObject({ outcome: "could_not_read", reason: "office_unreachable", row: null });
    expect(verdict()).toBe("unverified");
  });

  it("is stored when the reader itself throws, or its keys are missing", async () => {
    const throwing: HostedScheduleReader = { source: "opendental", readById: async () => { throw new Error("boom with Jordan Ellis"); }, listDay: async () => { throw new Error("no"); } };
    expect(await poll({ scheduleReader: async () => throwing })).toMatchObject({ ok: true, result: { status: "ready" } });
    expect((await stored())[0].item).toMatchObject({ outcome: "could_not_read", reason: "network" });
    expect(JSON.stringify(await stored())).not.toContain("Jordan");

    await ctx.db.delete(scheduleReads);
    resetDemoCalls();
    const noKeys = async (): Promise<HostedScheduleReader> => { throw new Error("no keys"); };
    expect(await poll({ scheduleReader: noKeys })).toMatchObject({ ok: true, result: { status: "ready" } });
    expect((await stored())[0].item).toMatchObject({ outcome: "could_not_read", reason: "unauthorized" });
  });

  it("a database that fails leaves the call checked without the schedule, never an error, and the read still pending", async () => {
    const broken = { select: () => { throw new Error("db down"); } };
    const answer = await demoCallResult(CALL, { now: () => clock, getCall: async () => record(), db: broken, backend: "opendental", scheduleReader: reader });
    expect(answer).toMatchObject({ ok: true, result: { status: "ready", scheduleReads: [{ ref: REF }] } });
    // Not kept as final: the next poll, with the database back, reads.
    found();
    after(MIN_ASK_MS);
    expect(await poll()).toMatchObject({ ok: true, result: { status: "ready" } });
    expect(await stored()).toHaveLength(1);
    expect(verdict()).toBe("passed");
  });
});

describe("how often one ref is read", () => {
  it("never twice inside 30 seconds, then again after, and stops after the attempts run out", async () => {
    found();
    od.setOfficeOffline(true);
    await poll();
    expect(requestsForRow()).toBe(1);

    after(MIN_READ_GAP_MS - 3_000);
    const early = await poll();
    expect(early).toMatchObject({ ok: true, result: { scheduleReads: [{ ref: REF, dueInSec: 3 }] } });
    expect(requestsForRow()).toBe(1);
    expect(await stored()).toHaveLength(1);

    after(3_000);
    await poll();
    expect(requestsForRow()).toBe(2);

    od.setOfficeOffline(false);
    after(MIN_READ_GAP_MS);
    const third = await poll();
    expect(requestsForRow()).toBe(3);
    expect(verdict()).toBe("passed");
    // Found: nothing more is waited for.
    expect(third.ok && "scheduleReads" in third.result).toBe(false);
  });

  it("gives up after the attempts, and the failure stands", async () => {
    od.setOfficeOffline(true);
    for (let i = 0; i < MAX_SETTLED_ATTEMPTS; i++) {
      await poll();
      after(MIN_READ_GAP_MS);
    }
    expect(await stored()).toHaveLength(MAX_SETTLED_ATTEMPTS);
    const last = await poll();
    expect(last.ok && "scheduleReads" in last.result).toBe(false);
    expect(await stored()).toHaveLength(MAX_SETTLED_ATTEMPTS);
  });

  it("a restart loses nothing: the stored read is used, not read again", async () => {
    found();
    await poll();
    expect(requestsForRow()).toBe(1);
    resetDemoCalls();
    after(60_000);
    await poll();
    expect(requestsForRow()).toBe(1);
    expect(await stored()).toHaveLength(1);
    expect(verdict()).toBe("passed");
  });

  it("a read taken before the settle time does not count: the ref is read once it has settled", async () => {
    found();
    await ctx.db.insert(scheduleReads).values({
      callId: CALL, forSeq: 6, ref: REF, readAt: new Date(DUE - 120_000),
      item: { kind: "schedule_read", source: "opendental", via: "by_id", ref: REF, forSeq: 6, clock: "offset_verified", readAtMs: DUE - 120_000, outcome: "absent", reason: null, serverTimeMs: null, row: null, history: { status: "not_read" } },
    });
    await poll();
    expect(requestsForRow()).toBe(1);
    expect(await stored()).toHaveLength(2);
    expect(verdict()).toBe("passed");
  });
});

describe("what the stored reads say about the call", () => {
  it("absent, with a history read of no events at all, is violated only on a second sample 30 s later", async () => {
    const first = await poll();
    expect((await stored())[0].item).toMatchObject({ outcome: "absent", history: { status: "read", deletedAtMs: null, events: 0 } });
    expect(od.requests.some((r) => r.url.includes("/histappointments?AptNum=5001"))).toBe(true);
    // One sample is not enough for a public Failed: the answer says a second read is coming, and the call is not Failed.
    expect(first).toMatchObject({ ok: true, result: { scheduleReads: [{ ref: REF, dueInSec: MIN_READ_GAP_MS / 1000 }] } });
    expect(verdict()).toBe("unverified");
    after(MIN_READ_GAP_MS - 3_000);
    await poll();
    expect(await stored()).toHaveLength(1);
    after(3_000);
    const second = await poll();
    expect(await stored()).toHaveLength(2);
    expect(verdict()).toBe("violated");
    expect(second.ok && "scheduleReads" in second.result).toBe(false);
  });

  it("an absent read with no history in is read again, within the attempt cap", async () => {
    od.script({ status: 404, body: '"Appointment not found."' }, { status: 200, body: '{"not":"a list"}' });
    await poll();
    expect((await stored())[0].item).toMatchObject({ outcome: "absent", history: { status: "could_not_read" } });
    after(MIN_READ_GAP_MS);
    await poll();
    const rows = await stored();
    expect(rows).toHaveLength(2);
    expect(rows[1].item).toMatchObject({ outcome: "absent", history: { status: "read", events: 0 } });
  });

  it("is judged as of the newest read when the reader's clock runs ahead of the store's", async () => {
    found();
    const fast = async (): Promise<HostedScheduleReader> => {
      readerCalls += 1;
      return createOpenDentalReader({ keys: { developerKey: "dev", customerKey: "cust" }, fetch: od.fetch, now: () => clock + 1_000, sleep: async () => {}, minGapMs: 0, maxAttempts: 1 });
    };
    await poll({ scheduleReader: fast });
    expect((await stored())[0].item.readAtMs).toBe(clock + 1_000);
    // The read made a second "in the future" is not dropped: the answer is not schedule_not_read, and is final.
    expect(verdict()).toBe("passed");
  });

  it("a found row whose offset is not the practice zone's reads as offset_unverified", async () => {
    found({ AptDateTime: "2026-12-14 11:00:00 -07:00" });
    await poll();
    expect((await stored())[0].item).toMatchObject({ outcome: "found", clock: "offset_unverified" });
  });

  it("absent, then a Deleted row stamped after the call ended, is unverified changed_after_call", async () => {
    // The by-id read answers 404; the history then shows the booking made and removed half an hour after the call.
    const made = { HistApptAction: "Created", HistDateTStamp: "2026-12-14 07:00:30 -08:00" };
    const gone = { HistApptAction: "Deleted", HistDateTStamp: "2026-12-14 07:30:00 -08:00" };
    od.script({ status: 404, body: '"Appointment not found."' }, { status: 200, body: JSON.stringify([made, gone]) });
    await poll();
    expect((await stored())[0].item).toMatchObject({ outcome: "absent", history: { status: "read", events: 2, deletedAtMs: Date.UTC(2026, 11, 14, 15, 30, 0) } });
    expect(verdict()).toBe("unverified");
    expect(cachedDemoReport(CALL, clock)?.results.find((r) => r.contract === "booked_on_schedule")?.findings[0].gaps).toEqual(["changed_after_call"]);
  });

  it("absent, with a history that could not be read, is unverified", async () => {
    od.script({ status: 404, body: '"Appointment not found."' }, { status: 200, body: '{"not":"a list"}' });
    await poll();
    expect((await stored())[0].item).toMatchObject({ outcome: "absent", history: { status: "could_not_read", reason: "unreadable_response" } });
    expect(verdict()).toBe("unverified");
  });

  it("found: the history is not asked for", async () => {
    found();
    await poll();
    expect(od.requests.some((r) => r.url.includes("/histappointments"))).toBe(false);
  });

  it("absent with a reader that has no readHistory stays unverified: it cannot say the booking was never made", async () => {
    noHistory = true;
    await poll();
    expect((await stored())[0].item).toMatchObject({ outcome: "absent", history: { status: "not_read" } });
    expect(verdict()).toBe("unverified");
  });

  it("found and active at the spoken time is passed", async () => {
    found();
    await poll();
    expect(verdict()).toBe("passed");
  });

  it("found at another time than the one spoken is violated", async () => {
    found({ AptDateTime: "2026-12-14 15:00:00 -08:00" });
    await poll();
    expect(verdict()).toBe("violated");
  });
});

describe("the local backend", () => {
  it("does nothing: no reader, no row, no field, and the call is checked as before", async () => {
    found();
    const answer = await poll({ backend: "local" });
    expect(answer).toMatchObject({ ok: true, result: { status: "ready" } });
    expect(answer.ok && "scheduleReads" in answer.result).toBe(false);
    expect(readerCalls).toBe(0);
    expect(requestsForRow()).toBe(0);
    expect(await stored()).toHaveLength(0);
  });

  it("a call whose policy has no schedule is left alone on the Open Dental backend too", async () => {
    const other = { ...record(), agent_id: "agent_other" };
    expect(await demoCallResult(CALL, { now: () => clock, getCall: async () => other, db: ctx.db, backend: "opendental", scheduleReader: reader })).toEqual({ ok: false, code: "not_found" });
    expect(readerCalls).toBe(0);
  });
});

describe("retention", () => {
  it("schedule reads are deleted after a day, with the request log, and newer ones stay", async () => {
    const now = new Date("2026-12-15T12:00:00Z");
    const item = (readAtMs: number) => ({ kind: "schedule_read" as const, source: "opendental" as const, via: "by_id" as const, ref: REF, forSeq: 6, clock: "offset_verified" as const, readAtMs, outcome: "absent" as const, reason: null, serverTimeMs: null, row: null, history: { status: "not_read" as const } });
    const old = new Date(now.getTime() - 25 * 3_600_000);
    const fresh = new Date(now.getTime() - 23 * 3_600_000);
    await ctx.db.insert(scheduleReads).values([
      { callId: "call_old", forSeq: 6, ref: REF, readAt: old, item: item(old.getTime()) },
      { callId: "call_new", forSeq: 6, ref: REF, readAt: fresh, item: item(fresh.getTime()) },
    ]);
    await purge(ctx.db, now);
    expect((await stored()).map((r) => r.callId)).toEqual(["call_new"]);
  });
});

describe("the provider the agent named, with providers read from the practice (a real clinic)", () => {
  const finding = () => cachedDemoReport(CALL, clock)?.results.find((r) => r.contract === "booked_on_schedule")?.findings[0];

  it("reads the practice's providers once alongside the record, and the right provider is passed", async () => {
    found();
    await poll({ providerSource: "reader" });
    expect(requestsForProviders()).toBe(1);
    expect(verdict()).toBe("passed");
    expect(cachedDemoReport(CALL, clock)?.schedule?.providers).toMatchObject({ v: 1, status: "read" });
  });

  it("a booking under another provider than the one named is violated, in names and never ids", async () => {
    found({ ProvNum: 1 });
    await poll({ providerSource: "reader" });
    expect(verdict()).toBe("violated");
    expect(finding()?.text).toMatch(/^Told Dr\. Priya Nair\. The schedule has Dr\. Osei\./);
  });

  it("is not read again on the next polls, inside the cache time, even after a restart", async () => {
    found();
    await poll({ providerSource: "reader" });
    after(60_000);
    resetDemoCalls();
    await poll({ providerSource: "reader" });
    expect(requestsForProviders()).toBe(1);
  });

  it("is read again once the cache time has passed", async () => {
    found();
    await poll({ providerSource: "reader" });
    after(PROVIDERS_TTL_MS + 1_000);
    resetDemoCalls();
    await poll({ providerSource: "reader" });
    expect(requestsForProviders()).toBe(2);
    expect(verdict()).toBe("passed");
  });

  it("is not read at all when no record is found on the schedule", async () => {
    await poll({ providerSource: "reader" });
    expect(requestsForProviders()).toBe(0);
  });

  it("when the list could not be read the call is unverified, schedule_provider_unknown, and a retry is waiting", async () => {
    found();
    // The by-id read answers normally; the providers read is the next request and fails.
    const flaky = async (): Promise<HostedScheduleReader> => {
      const real = await reader();
      return { ...real, readProviders: async () => ({ outcome: "could_not_read", reason: "server_error", readAtMs: clock }) };
    };
    const first = await poll({ providerSource: "reader", scheduleReader: flaky });
    expect(verdict()).toBe("unverified");
    expect(finding()?.gaps).toEqual(["schedule_provider_unknown"]);
    expect(first).toMatchObject({ ok: true, result: { scheduleReads: [{ ref: REF, dueInSec: MIN_READ_GAP_MS / 1000 }] } });
    // The list comes back: the next poll reads it again and judges the call.
    resetDemoCalls();
    after(MIN_READ_GAP_MS);
    await poll({ providerSource: "reader" });
    expect(verdict()).toBe("passed");
  });

  it("a failed list is tried a few times, then the failure stands", async () => {
    found();
    let tries = 0;
    const down = async (): Promise<HostedScheduleReader> => ({ ...(await reader()), readProviders: async () => { tries += 1; return { outcome: "could_not_read", reason: "network", readAtMs: clock }; } });
    let last: Awaited<ReturnType<typeof poll>> | undefined;
    for (let i = 0; i < MAX_SETTLED_ATTEMPTS + 2; i++) {
      resetDemoCalls();
      last = await poll({ providerSource: "reader", scheduleReader: down });
      after(MIN_READ_GAP_MS);
    }
    expect(tries).toBe(MAX_SETTLED_ATTEMPTS);
    expect(last?.ok && "scheduleReads" in last.result).toBe(false);
    expect(verdict()).toBe("unverified");
  });

  it("a reader with no providers read leaves the list not read, and a named provider unverified", async () => {
    found();
    const without = async (): Promise<HostedScheduleReader> => {
      const { readProviders, ...rest } = await reader();
      void readProviders;
      return rest;
    };
    await poll({ providerSource: "reader", scheduleReader: without });
    expect(cachedDemoReport(CALL, clock)?.schedule?.providers).toEqual({ v: 1, status: "not_read" });
    expect(finding()?.gaps).toEqual(["schedule_provider_unknown"]);
  });

  it("keeps the last good list when a refresh fails", async () => {
    found();
    await poll({ providerSource: "reader" });
    after(PROVIDERS_TTL_MS + 1_000);
    resetDemoCalls();
    od.script({ status: 500, body: '"boom"' });
    await poll({ providerSource: "reader", scheduleReader: async () => createOpenDentalReader({ keys: { developerKey: "dev", customerKey: "cust" }, fetch: od.fetch, now: () => clock, sleep: async () => {}, minGapMs: 0, maxAttempts: 1 }) });
    expect(verdict()).toBe("passed");
  });
});

describe("the provider the agent named, on the hosted demo", () => {
  const finding = () => cachedDemoReport(CALL, clock)?.results.find((r) => r.contract === "booked_on_schedule")?.findings[0];

  it("uses the demo clinic's doctors, not Open Dental's: Dr. Osei on ProvNum 1 passes", async () => {
    // Open Dental's test database has other people under these numbers; the demo agent never says their names.
    od.setProviders([providerRow(1, { FName: "Brian", LName: "Albert" }), providerRow(3, { FName: "Sarah", LName: "Lexington" })]);
    found({ ProvNum: 1 });
    await poll({ raw: record("You're booked for Monday, December 14 at 2 PM with Dr. Amara Osei.") });
    expect(verdict()).toBe("passed");
    expect(requestsForProviders()).toBe(0);
    expect(cachedDemoReport(CALL, clock)?.schedule?.providers).toEqual({
      v: 1,
      status: "read",
      list: [
        { id: "1", names: ["Dr. Osei", "Amara Osei", "Dr. Torres", "Miguel Torres"] },
        { id: "3", names: ["Dr. Nair", "Priya Nair"] },
      ],
    });
  });

  it("a row under another ProvNum is violated, in the demo's names", async () => {
    found({ ProvNum: 3 });
    await poll({ raw: record("You're booked for Monday, December 14 at 2 PM with Dr. Osei.") });
    expect(verdict()).toBe("violated");
    expect(finding()?.text).toMatch(/^Told Dr\. Osei\. The schedule has Dr\. Nair\. /);
  });

  it("two demo doctors on one ProvNum share an id, so either name passes on it", async () => {
    found({ ProvNum: 1 });
    await poll({ raw: record("You're booked for Monday, December 14 at 2 PM with Dr. Torres.") });
    expect(verdict()).toBe("passed");
  });

  it("a row not yet mapped to a ProvNum uses the demo mapping by name", async () => {
    await ctx.db.delete(providersTable);
    await ctx.db.insert(providersTable).values({ name: "Dr. Priya Nair", specialty: "Pediatrics", odProvNum: null, odOp: null });
    found({ ProvNum: 3 });
    await poll();
    expect(verdict()).toBe("passed");
  });

  it("a database that cannot list the doctors leaves them not read, never an empty list", async () => {
    const { demoClinicProviders } = await import("./schedule");
    expect(
      await demoClinicProviders({
        select: () => {
          throw new Error("down");
        },
      }),
    ).toEqual({ v: 1, status: "not_read" });
  });
});

describe("providersFor under concurrent polls", () => {
  it("shares one read per source: two polls at once read once, and a later failure never erases a good list", async () => {
    const { providersFor } = await import("./schedule");
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow: HostedScheduleReader = {
      source: "opendental",
      readById: async () => { throw new Error("unused"); },
      listDay: async () => { throw new Error("unused"); },
      readProviders: async () => {
        calls += 1;
        await gate;
        return calls === 1 ? { outcome: "read", providers: [{ id: "1", names: ["Dr. Osei"] }], readAtMs: clock } : { outcome: "could_not_read", reason: "network", readAtMs: clock };
      },
    };
    const a = providersFor(Promise.resolve(slow), "src-x", clock);
    const b = providersFor(Promise.resolve(slow), "src-x", clock);
    release();
    const [ra, rb] = await Promise.all([a, b]);
    expect(calls).toBe(1);
    expect(ra.providers.status).toBe("read");
    expect(rb.providers).toEqual(ra.providers);
    // A refresh that fails after the good list keeps it.
    const later = await providersFor(Promise.resolve(slow), "src-x", clock + PROVIDERS_TTL_MS + 1);
    expect(later.providers.status).toBe("read");
  });
});
