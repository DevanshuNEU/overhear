// @vitest-environment node
// Local schedule checks: enrol after a pull, then tick. Real engine, real check store in a temporary OVERHEAR_HOME, and the
// in-memory Open Dental on a fake clock. Nothing touches the network.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { analyzeRetellCall } from "@/engine/analyze";
import { ev, type ItemSpec } from "@/engine/testing/build";
import { toRetell } from "@/engine/testing/retell";
import type { CallReport } from "@/report/schema";
import { appointmentRow, createFakeOpenDental, fakeClock, providerRow } from "@/schedule/opendental/fake";
import { loadProviders, nextStored, saveProviders, type StoredProviders } from "@/schedule/providers-store";
import { MIN_READ_GAP_MS, PROVIDERS_TTL_MS } from "@/schedule/read-helpers";
import type { ScheduleProviders } from "@/report/schema";
import { providersDue } from "./providers";
import { createOpenDentalReader, resetGatesForTests } from "@/schedule/opendental/client";
import { checksDir, listChecks, loadCheck, localCheckStore } from "@/schedule/store";
import { enrollChecks } from "./enroll";
import { finishRemoval, startRemoval } from "@/local-store/removal-epoch";
import { newCheck } from "@/schedule/lifecycle";
import { kickScheduleTick, MIN_TICK_GAP_MS, resetTickForTests, scheduleTick, whenTickIdle, type TickDeps } from "./tick";

const KEYS = { developerKey: "DEVKEYabc123", customerKey: "CUSTKEYdef456" };
// Monday 14 December 2026, 07:00 Pacific. The call lasts one minute and the policy settles for one minute.
const START = Date.UTC(2026, 11, 14, 15, 0, 0);
const END = START + 60_000;
const DUE = END + 60_000;
const CALL = "call_local";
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
});

function makeReport(): CallReport {
  const out = analyzeRetellCall(record(), { tz: "UTC", demoAgentId: "agent_demo" });
  if (out.kind !== "report") throw new Error("fixture is not a report");
  return out.report;
}

let root: string;
let clock: ReturnType<typeof fakeClock>;
let fake: ReturnType<typeof createFakeOpenDental>;
let report: CallReport;

beforeEach(() => {
  resetGatesForTests();
  resetTickForTests();
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "overhear-local-schedule-")));
  vi.stubEnv("OVERHEAR_HOME", path.join(root, "home"));
  clock = fakeClock(DUE - 30_000);
  fake = createFakeOpenDental({ now: clock.now, ...KEYS });
  report = makeReport();
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

const deps = (over: TickDeps = {}): TickDeps => ({
  reports: () => [report],
  keys: async () => KEYS,
  reader: (keys) => createOpenDentalReader({ keys, fetch: fake.fetch, now: clock.now, sleep: clock.sleep, minGapMs: 0, maxAttempts: 1 }),
  now: clock.now,
  ...over,
});
const stateOf = async () => (await loadCheck(CALL, 3))?.state ?? (await listChecks()).checks[0]?.state;
// The provider list sits in the same folder; these tests are about the check files.
const checkNames = () => fs.readdirSync(checksDir()).filter((n) => n !== "providers.json");
const appointmentRequests = () => fake.requests.filter((r) => !r.url.includes("/providers"));
const file = () => path.join(checksDir(), checkNames()[0]);
const found = () => fake.upsert(appointmentRow(Number(REF), { ProvNum: 3, AptDateTime: "2026-12-14 11:00:00 -08:00", SecDateTEntry: "2026-12-14 07:00:30 -08:00", DateTStamp: "2026-12-14 07:00:30 -08:00" }));

describe("enrollChecks", () => {
  it("makes one check per booking from the call's end, with ids and times only", async () => {
    const result = await enrollChecks(localCheckStore, [report], clock.now());
    expect(result).toEqual({ enrolled: 1, existing: 0, skipped: 0 });
    const names = checkNames();
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(new RegExp(`^${CALL}-\\d+\\.json$`));
    const f = (await listChecks()).checks[0];
    expect(f.providersTracked).toBe(true);
    expect(f).toMatchObject({ callId: CALL, ref: REF, practiceTz: "America/Los_Angeles", callEndMs: END, settleMs: 60_000, state: "awaiting_settle", visitDate: "2026-12-14", reads: [] });
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600);
    expect(fs.statSync(checksDir()).mode & 0o777).toBe(0o700);
    const text = fs.readFileSync(file(), "utf8");
    for (const word of ["Jordan", "Ellis", "Nair", "1985", "booked for"]) expect(text).not.toContain(word);
  });

  it("is idempotent: enrolling the same call twice changes nothing", async () => {
    await enrollChecks(localCheckStore, [report], clock.now());
    const before = fs.readFileSync(file(), "utf8");
    const again = await enrollChecks(localCheckStore, [report], clock.now() + 60_000);
    expect(again).toEqual({ enrolled: 0, existing: 1, skipped: 0 });
    expect(fs.readFileSync(file(), "utf8")).toBe(before);
    expect(checkNames()).toHaveLength(1);
  });

  it("enrols nothing for a report whose policy has no schedule block", async () => {
    const plain = structuredClone(report);
    delete plain.policy.schedule;
    expect(await enrollChecks(localCheckStore, [plain], clock.now())).toEqual({ enrolled: 0, existing: 0, skipped: 0 });
    expect(fs.existsSync(checksDir())).toBe(false);
  });

  it("leaves a corrupt file for the same booking alone", async () => {
    await enrollChecks(localCheckStore, [report], clock.now());
    fs.writeFileSync(file(), "not json", { mode: 0o600 });
    const result = await enrollChecks(localCheckStore, [report], clock.now());
    expect(result.enrolled).toBe(0);
    expect(fs.readFileSync(file(), "utf8")).toBe("not json");
  });
});

describe("enrol and a corrupt file with a long name", () => {
  it("never overwrites a corrupt check whose call id is 100 characters", async () => {
    const long = structuredClone(report);
    long.callId = "c".repeat(100);
    await enrollChecks(localCheckStore, [long], clock.now());
    const name = checkNames()[0];
    expect(name.length).toBeGreaterThan(100);
    fs.writeFileSync(path.join(checksDir(), name), "not json", { mode: 0o600 });
    const result = await enrollChecks(localCheckStore, [long], clock.now());
    expect(result.enrolled).toBe(0);
    expect(fs.readFileSync(path.join(checksDir(), name), "utf8")).toBe("not json");
  });
});

describe("a kick refused inside the 15 s wait", () => {
  it("leaves one deferred tick, so a pull that finished late is still enrolled", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "1");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: DUE + 1_000 });
    try {
      let reports: CallReport[] = [];
      const d = deps({ now: () => Date.now(), reports: () => reports });
      expect((await scheduleTick(d)).ran).toBe(true);
      await vi.advanceTimersByTimeAsync(1_000);
      reports = [report];
      kickScheduleTick(d);
      kickScheduleTick(d);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(fs.existsSync(checksDir())).toBe(false);
      await vi.advanceTimersByTimeAsync(MIN_TICK_GAP_MS);
      // The timer fired a kick; wait for the tick it started to finish (real I/O), then look.
      await new Promise((r) => setImmediate(r));
      await whenTickIdle();
      expect(fs.existsSync(checksDir()) ? checkNames() : []).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      resetTickForTests();
      vi.useRealTimers();
    }
  });
});

describe("scheduleTick", () => {
  it("enrols, but reads nothing before the settle time", async () => {
    clock = fakeClock(END + 10_000);
    const out = await scheduleTick(deps({ now: clock.now }));
    expect(out).toMatchObject({ ran: true, enrolled: { enrolled: 1 }, reads: { read: 0 } });
    expect(appointmentRequests()).toHaveLength(0);
    expect(await stateOf()).toBe("awaiting_settle");
  });

  it("reads a settled booking once, by id, with GET", async () => {
    found();
    await scheduleTick(deps());
    clock.advance(40_000);
    const out = await scheduleTick(deps());
    expect(out).toMatchObject({ ran: true, reads: { read: 1 } });
    expect(await stateOf()).toBe("on_schedule");
    expect(appointmentRequests().map((r) => r.method)).toEqual(["GET"]);
    expect(fake.requests.every((r) => r.method === "GET")).toBe(true);
    const f = (await listChecks()).checks[0];
    expect(f.reads[0]).toMatchObject({ outcome: "found", ref: REF });
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600);
    const text = fs.readFileSync(file(), "utf8");
    expect(text).not.toContain(KEYS.developerKey);
    expect(text).not.toContain(KEYS.customerKey);
  });

  it("a ghost needs two samples at least 30 s apart", async () => {
    clock = fakeClock(DUE + 1_000);
    await scheduleTick(deps({ now: clock.now }));
    expect(await stateOf()).toBe("pending");
    clock.advance(MIN_TICK_GAP_MS + 1_000);
    await scheduleTick(deps({ now: clock.now }));
    expect(await stateOf()).toBe("pending");
    clock.advance(31_000);
    await scheduleTick(deps({ now: clock.now }));
    expect(await stateOf()).toBe("ghost");
  });

  it("backs off when a read fails, and never calls that absent", async () => {
    found();
    fake.setOfficeOffline(true);
    clock = fakeClock(DUE + 1_000);
    await scheduleTick(deps({ now: clock.now }));
    expect(await stateOf()).toBe("read_failed");
    const f = (await listChecks()).checks[0];
    expect(f.reads[0].outcome).toBe("could_not_read");
    expect(f.retry?.nextAtMs).toBeGreaterThan(clock.now());
    // A tick after the 15 s floor, still inside the backoff: no new read.
    const before = fake.requests.length;
    clock.advance(MIN_TICK_GAP_MS + 1_000);
    await scheduleTick(deps({ now: clock.now }));
    expect(fake.requests).toHaveLength(before);
    fake.setOfficeOffline(false);
    clock.advance(2 * 60_000);
    await scheduleTick(deps({ now: clock.now }));
    expect(await stateOf()).toBe("on_schedule");
  });

  it("does nothing with the schedule when no keys are stored", async () => {
    clock = fakeClock(DUE + 1_000);
    const out = await scheduleTick(deps({ now: clock.now, keys: async () => Promise.reject(new Error("keys_missing")) }));
    expect(out).toMatchObject({ ran: true, enrolled: { enrolled: 0 }, reads: null });
    expect(fake.requests).toHaveLength(0);
    expect(fs.existsSync(checksDir())).toBe(false);
  });

  it("stops retrying after 8 failed reads in a row, and never turns that into a Failed state", async () => {
    found();
    fake.setOfficeOffline(true);
    clock = fakeClock(DUE + 1_000);
    for (let i = 0; i < 8; i++) {
      await scheduleTick(deps({ now: clock.now }));
      clock.advance(16 * 60_000);
    }
    const f = (await listChecks()).checks[0];
    expect(f.state).toBe("read_failed");
    expect(f.retry).toBeNull();
    expect(f.failures).toBe(8);
    const before = fake.requests.length;
    clock.advance(24 * 60 * 60_000);
    await scheduleTick(deps({ now: clock.now }));
    expect(fake.requests).toHaveLength(before);
    expect((await listChecks()).checks[0].state).toBe("read_failed");
  });

  it("stops retrying once the visit day has passed", async () => {
    found();
    fake.setOfficeOffline(true);
    // Two days after the visit day (2026-12-14, Pacific).
    clock = fakeClock(DUE + 2 * 24 * 60 * 60_000);
    await scheduleTick(deps({ now: clock.now }));
    const f = (await listChecks()).checks[0];
    expect(f.state).toBe("read_failed");
    expect(f.retry).toBeNull();
    expect(f.failures).toBe(1);
  });

  it("with the real keys file absent, reads nothing", async () => {
    clock = fakeClock(DUE + 1_000);
    const out = await scheduleTick({ reports: () => [report], now: clock.now });
    expect(out).toMatchObject({ ran: true, reads: null });
  });

  it("runs one tick at a time", async () => {
    clock = fakeClock(DUE + 1_000);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const slow = deps({ now: clock.now, keys: async () => (await gate, KEYS) });
    const first = scheduleTick(slow);
    const second = await scheduleTick(slow);
    expect(second).toEqual({ ran: false, why: "busy", inMs: MIN_TICK_GAP_MS });
    release();
    expect((await first).ran).toBe(true);
  });

  it("runs at most once every 15 seconds", async () => {
    found();
    clock = fakeClock(DUE + 1_000);
    expect((await scheduleTick(deps({ now: clock.now }))).ran).toBe(true);
    clock.advance(MIN_TICK_GAP_MS - 1);
    expect(await scheduleTick(deps({ now: clock.now }))).toEqual({ ran: false, why: "too_soon", inMs: 1 });
    clock.advance(1);
    expect((await scheduleTick(deps({ now: clock.now }))).ran).toBe(true);
  });

  it("never throws, even when the store is broken", async () => {
    const broken = { list: async () => Promise.reject(new Error("boom")), save: async () => Promise.reject(new Error("boom")) };
    await expect(scheduleTick(deps({ store: broken }))).resolves.toMatchObject({ ran: true });
  });
});

describe("a tick that is reading when something is removed", () => {
  const twoDue = async () => {
    await scheduleTick(deps());
    await localCheckStore.save(newCheck({ callId: "call_two", forSeq: 1, ref: "5002", practiceTz: "America/Los_Angeles", callEndMs: END, settleMs: 60_000, visitDate: "2026-12-14", nowMs: START }));
    clock.advance(40_000);
  };

  it("makes no read after a removal starts", async () => {
    found();
    await twoDue();
    let reads = 0;
    const out = await scheduleTick(
      deps({
        reader: (keys) => {
          const inner = createOpenDentalReader({ keys, fetch: fake.fetch, now: clock.now, sleep: clock.sleep, minGapMs: 0, maxAttempts: 1 });
          return {
            ...inner,
            readById: async (ref: string) => {
              reads += 1;
              // Remove everything begins while this read is under way.
              startRemoval();
              return inner.readById(ref);
            },
          };
        },
      }),
    );
    try {
      expect(out).toMatchObject({ ran: true });
      expect(reads).toBe(1);
      expect(appointmentRequests()).toHaveLength(1);
    } finally {
      finishRemoval();
    }
  });

  it("makes no read after the Open Dental keys were removed or replaced", async () => {
    found();
    await twoDue();
    let stamp: string | null = "keys-1";
    let reads = 0;
    await scheduleTick(
      deps({
        keysStamp: async () => stamp,
        reader: (keys) => {
          const inner = createOpenDentalReader({ keys, fetch: fake.fetch, now: clock.now, sleep: clock.sleep, minGapMs: 0, maxAttempts: 1 });
          return {
            ...inner,
            readById: async (ref: string) => {
              reads += 1;
              stamp = null;
              return inner.readById(ref);
            },
          };
        },
      }),
    );
    expect(reads).toBe(1);
  });
});

describe("the provider list in a tick", () => {
  const providerGets = () => fake.requests.filter((r) => r.url.includes("/providers?Offset=0")).length;
  beforeEach(() => fake.setProviders([providerRow(3, { FName: "Priya", LName: "Nair" })]));

  it("reads it once while checks are pending, and not again within the TTL", async () => {
    found();
    await scheduleTick(deps());
    expect(providerGets()).toBeGreaterThan(0);
    const stored = await loadProviders();
    expect(stored).toMatchObject({ result: { status: "read", list: [{ id: "3", names: expect.arrayContaining(["Dr. Nair"]) }] }, failures: 0 });
    const reads = providerGets();
    clock.advance(40_000);
    await scheduleTick(deps());
    clock.advance(MIN_TICK_GAP_MS + 1_000);
    await scheduleTick(deps());
    expect(providerGets()).toBe(reads);
    // Past the TTL and a check still pending (the settle time has not come): read again, once.
    clock = fakeClock(DUE - 30_000 + PROVIDERS_TTL_MS + 1_000);
    const first = await loadProviders();
    await localCheckStore.save({ ...(await listChecks()).checks[0], state: "pending", reads: [], retry: null });
    await scheduleTick(deps({ now: clock.now }));
    expect(providerGets()).toBe(reads + 1);
    expect((await loadProviders())!.readAtMs).toBeGreaterThan(first!.readAtMs);
  });

  it("makes no provider read when no check is pending", async () => {
    clock = fakeClock(DUE + 1_000);
    await scheduleTick(deps({ now: clock.now, reports: () => [] }));
    expect(providerGets()).toBe(0);
    expect(await loadProviders()).toBeNull();
    // A settled booking is not pending either.
    found();
    await scheduleTick(deps({ now: clock.now }));
    clock.advance(MIN_TICK_GAP_MS + 1_000);
    await scheduleTick(deps({ now: clock.now }));
    expect(await stateOf()).toBe("on_schedule");
    const before = providerGets();
    fake.setProviders([providerRow(9)]);
    clock.advance(PROVIDERS_TTL_MS + 1_000);
    await scheduleTick(deps({ now: clock.now }));
    expect(providerGets()).toBe(before);
  });

  it("still makes the appointment reads when the provider read fails, and backs off", async () => {
    found();
    fake.script("network");
    clock = fakeClock(DUE + 1_000);
    await scheduleTick(deps({ now: clock.now }));
    expect(await stateOf()).toBe("on_schedule");
    expect((await loadProviders())).toMatchObject({ result: { status: "could_not_read" }, failures: 1 });
    expect(providerGets()).toBe(1);
    // Inside the 30 s back-off: no new read. After it: tried again, and a good read ends the failures.
    await localCheckStore.save({ ...(await listChecks()).checks[0], state: "pending", reads: [], retry: null });
    clock.advance(MIN_TICK_GAP_MS + 1_000);
    await scheduleTick(deps({ now: clock.now }));
    expect(providerGets()).toBe(1);
    clock.advance(MIN_READ_GAP_MS);
    await scheduleTick(deps({ now: clock.now }));
    expect(providerGets()).toBe(2);
    expect(await loadProviders()).toMatchObject({ result: { status: "read" }, failures: 0 });
  });

  it("never lets a provider store that throws stop the appointment reads", async () => {
    found();
    const broken = { load: async () => Promise.reject(new Error("boom")), save: async () => Promise.reject(new Error("boom")) };
    clock = fakeClock(DUE + 1_000);
    await scheduleTick(deps({ now: clock.now, providers: broken }));
    expect(await stateOf()).toBe("on_schedule");
  });
});

describe("the provider list and the keys", () => {
  const providerGets = () => fake.requests.filter((r) => r.url.includes("/providers?Offset=0")).length;
  beforeEach(() => fake.setProviders([providerRow(3, { FName: "Priya", LName: "Nair" })]));

  it("does not use a list kept under other keys, reads again, and keeps the new one", async () => {
    await saveProviders(nextStored(null, { v: 1, status: "read", list: [{ id: "9", names: ["Dr. Old"] }] }, clock.now() - 1_000, "keys-A"));
    found();
    await scheduleTick(deps({ keysStamp: async () => "keys-B" }));
    expect(providerGets()).toBe(1);
    const stored = await loadProviders();
    expect(stored?.keysStamp).toBe("keys-B");
    expect(JSON.stringify(stored)).not.toContain("Dr. Old");
  });

  it("keeps nothing when the keys were forgotten while the tick was reading", async () => {
    found();
    let calls = 0;
    // The first look is the keys the tick started with; by the time it would save, they are gone (Disconnect ran).
    const keysStamp = async () => (calls++ === 0 ? "keys-A" : null);
    await scheduleTick(deps({ keysStamp }));
    expect(providerGets()).toBe(1);
    expect(await loadProviders()).toBeNull();
  });

  it("does not read again every tick when the save keeps failing", async () => {
    found();
    const broken = { load: async () => null, save: async () => Promise.reject(new Error("disk")) };
    await scheduleTick(deps({ providers: broken }));
    expect(providerGets()).toBe(1);
    await localCheckStore.save({ ...(await listChecks()).checks[0], state: "pending", reads: [], retry: null });
    clock.advance(MIN_TICK_GAP_MS + 1_000);
    await scheduleTick(deps({ providers: broken }));
    expect(providerGets()).toBe(1);
    clock.advance(MIN_READ_GAP_MS);
    await scheduleTick(deps({ providers: broken }));
    expect(providerGets()).toBe(2);
  });

  it("copies the list into a booking when it stops being checked, once", async () => {
    found();
    await scheduleTick(deps());
    expect((await listChecks()).checks[0].providersAtSettle).toBeUndefined();
    clock.advance(40_000);
    await scheduleTick(deps());
    const settled = (await listChecks()).checks[0];
    expect(settled.state).toBe("on_schedule");
    expect(settled.providersAtSettle).toMatchObject({ status: "read", list: [{ id: "3" }] });
    // A later list never replaces it.
    fake.setProviders([providerRow(8)]);
    clock.advance(PROVIDERS_TTL_MS + 1_000);
    await scheduleTick(deps());
    expect((await listChecks()).checks[0].providersAtSettle).toEqual(settled.providersAtSettle);
  });

  it("gives a booking that settled before this existed no copy, and does not give it one later", async () => {
    found();
    clock = fakeClock(DUE + 1_000);
    await enrollChecks(localCheckStore, [report], clock.now());
    const f = (await listChecks()).checks[0];
    await localCheckStore.save({ ...f, state: "on_schedule", history: [...f.history, { atMs: DUE, from: "awaiting_settle", to: "on_schedule", why: "found_active" }] });
    await scheduleTick(deps({ now: clock.now }));
    expect((await listChecks()).checks[0].providersAtSettle).toBeUndefined();
  });
});

describe("providersDue", () => {
  const read = (id: string): ScheduleProviders => ({ v: 1, status: "read", list: [{ id, names: [`Dr. P${id}`] }] });
  const failed: ScheduleProviders = { v: 1, status: "could_not_read", reason: "network" };
  const stored = (over: Partial<StoredProviders>): StoredProviders => ({ v: 1, readAtMs: 100, result: read("1"), good: read("1"), goodAtMs: 100, failures: 0, ...over });

  it("is due when missing, past the TTL, or a failure past its back-off", () => {
    expect(providersDue(null, 0)).toBe(true);
    expect(providersDue(stored({}), 100 + PROVIDERS_TTL_MS - 1)).toBe(false);
    expect(providersDue(stored({}), 100 + PROVIDERS_TTL_MS)).toBe(true);
    expect(providersDue(stored({ result: failed, failures: 1 }), 100 + MIN_READ_GAP_MS - 1)).toBe(false);
    expect(providersDue(stored({ result: failed, failures: 1 }), 100 + MIN_READ_GAP_MS)).toBe(true);
    expect(providersDue(stored({ result: failed, failures: 3 }), 100 + MIN_READ_GAP_MS)).toBe(false);
    expect(providersDue(stored({}), 50)).toBe(true);
  });
});
