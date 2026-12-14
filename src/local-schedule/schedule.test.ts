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
import { appointmentRow, createFakeOpenDental, fakeClock } from "@/schedule/opendental/fake";
import { createOpenDentalReader, resetGatesForTests } from "@/schedule/opendental/client";
import { checksDir, listChecks, loadCheck, localCheckStore } from "@/schedule/store";
import { enrollChecks } from "./enroll";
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
const file = () => path.join(checksDir(), fs.readdirSync(checksDir())[0]);
const found = () => fake.upsert(appointmentRow(Number(REF), { ProvNum: 3, AptDateTime: "2026-12-14 11:00:00 -08:00", SecDateTEntry: "2026-12-14 07:00:30 -08:00", DateTStamp: "2026-12-14 07:00:30 -08:00" }));

describe("enrollChecks", () => {
  it("makes one check per booking from the call's end, with ids and times only", async () => {
    const result = await enrollChecks(localCheckStore, [report], clock.now());
    expect(result).toEqual({ enrolled: 1, existing: 0, skipped: 0 });
    const names = fs.readdirSync(checksDir());
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(new RegExp(`^${CALL}-\\d+\\.json$`));
    const f = (await listChecks()).checks[0];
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
    expect(fs.readdirSync(checksDir())).toHaveLength(1);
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
    const name = fs.readdirSync(checksDir())[0];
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
      expect(fs.existsSync(checksDir()) ? fs.readdirSync(checksDir()) : []).toHaveLength(1);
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
    expect(fake.requests).toHaveLength(0);
    expect(await stateOf()).toBe("awaiting_settle");
  });

  it("reads a settled booking once, by id, with GET", async () => {
    found();
    await scheduleTick(deps());
    clock.advance(40_000);
    const out = await scheduleTick(deps());
    expect(out).toMatchObject({ ran: true, reads: { read: 1 } });
    expect(await stateOf()).toBe("on_schedule");
    expect(fake.requests.map((r) => r.method)).toEqual(["GET"]);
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
