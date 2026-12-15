// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CheckFile } from "./check-file";
import { dueOf, newCheck } from "./lifecycle";
import { createOpenDentalReader, resetGatesForTests } from "./opendental/client";
import { appointmentRow, createFakeOpenDental, fakeClock } from "./opendental/fake";
import { runDue } from "./run-due";
import { listChecks, loadCheck, saveCheck, localCheckStore } from "./store";

const KEYS = { developerKey: "DEVKEYabc123", customerKey: "CUSTKEYdef456" };
const START = 1_800_000_000_000;
const MIN = 60_000;
// The call ended at START. The visit is on the day after, so the morning read is in the future.
const MORNING = new Date(START + 36 * 60 * MIN).toISOString().slice(0, 10);

let root: string;

beforeEach(() => {
  resetGatesForTests();
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "overhear-run-due-")));
  vi.stubEnv("OVERHEAR_HOME", path.join(root, "home"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function setup() {
  const clock = fakeClock(START);
  const fake = createFakeOpenDental({ now: clock.now, ...KEYS });
  const reader = createOpenDentalReader({ keys: KEYS, fetch: fake.fetch, now: clock.now, sleep: clock.sleep });
  return { clock, fake, reader };
}

const booking = (over: Partial<Parameters<typeof newCheck>[0]> = {}) =>
  newCheck({ callId: "call_1", forSeq: 3, ref: "85", practiceTz: "America/Los_Angeles", callEndMs: START, settleMs: 2 * MIN, visitDate: MORNING, nowMs: START, ...over });

const stateOf = async (callId = "call_1", seq = 3) => (await loadCheck(callId, seq))?.state;

describe("runDue", () => {
  it("reads nothing before the settle time", async () => {
    const { clock, fake, reader } = setup();
    fake.upsert(appointmentRow(85));
    await saveCheck(booking());
    const summary = await runDue(localCheckStore, reader, clock.now() + MIN);
    expect(summary.read).toBe(0);
    expect(fake.requests).toHaveLength(0);
    expect(summary.counts.awaiting_settle).toBe(1);
  });

  it("reads a booking that is on the schedule, once, by id", async () => {
    const { clock, fake, reader } = setup();
    fake.upsert(appointmentRow(85));
    await saveCheck(booking());
    clock.advance(3 * MIN);
    const summary = await runDue(localCheckStore, reader, clock.now());
    expect(summary).toMatchObject({ read: 1, problems: [], errors: [] });
    expect(summary.counts.on_schedule).toBe(1);
    expect(fake.requests.map((r) => new URL(r.url).pathname.split("/").slice(-2).join("/"))).toEqual(["appointments/85"]);
    const f = (await loadCheck("call_1", 3)) as CheckFile;
    expect(f.reads).toHaveLength(1);
    expect(f.reads[0]).toMatchObject({ outcome: "found", via: "by_id", ref: "85", forSeq: 3 });
    expect(f.morningAtMs).not.toBeNull();
  });

  it("asks for the history only when the record is absent, and makes a ghost on the second run 30 s or more later", async () => {
    const { clock, fake, reader } = setup();
    await saveCheck(booking());
    clock.advance(3 * MIN);
    await runDue(localCheckStore, reader, clock.now());
    expect(await stateOf()).toBe("pending");
    const paths = () => fake.requests.map((r) => new URL(r.url).pathname.split("/").pop());
    expect(paths()).toEqual(["85", "histappointments"]);
    // Not due yet: 10 s later.
    clock.advance(10_000);
    expect((await runDue(localCheckStore, reader, clock.now())).read).toBe(0);
    clock.advance(30_000);
    const summary = await runDue(localCheckStore, reader, clock.now());
    expect(summary.read).toBe(1);
    expect(summary.counts.ghost).toBe(1);
    expect(await stateOf()).toBe("ghost");
  });

  it("a removal after the call is changed_after_call", async () => {
    const { clock, fake, reader } = setup();
    await saveCheck(booking());
    clock.advance(3 * MIN);
    fake.upsert(appointmentRow(85));
    fake.remove(85);
    await runDue(localCheckStore, reader, clock.now());
    // The fake keeps history rows (Created) but no removal row, so this is "events, no removal".
    expect(await stateOf()).toBe("changed_after_call");
  });

  it("an office that is off is read_failed, never absent, and recovers with the backoff", async () => {
    const { clock, fake, reader } = setup();
    fake.upsert(appointmentRow(85));
    fake.setOfficeOffline(true);
    await saveCheck(booking());
    clock.advance(3 * MIN);
    let summary = await runDue(localCheckStore, reader, clock.now());
    expect(summary.counts.read_failed).toBe(1);
    const f = (await loadCheck("call_1", 3)) as CheckFile;
    expect(f.reads[0].outcome).toBe("could_not_read");
    expect(f.retry?.nextAtMs).toBeGreaterThan(clock.now());
    // Too early for the retry.
    const early = fake.requests.length;
    summary = await runDue(localCheckStore, reader, clock.now());
    expect(summary.read).toBe(0);
    expect(fake.requests).toHaveLength(early);
    fake.setOfficeOffline(false);
    clock.advance(2 * MIN);
    summary = await runDue(localCheckStore, reader, clock.now());
    expect(summary.counts.on_schedule).toBe(1);
  });

  it("runs the morning read, and a booking gone by then is gone_after_call", async () => {
    const { clock, fake, reader } = setup();
    fake.upsert(appointmentRow(85));
    await saveCheck(booking());
    clock.advance(3 * MIN);
    await runDue(localCheckStore, reader, clock.now());
    fake.remove(85);
    clock.advance(40 * 60 * MIN);
    const summary = await runDue(localCheckStore, reader, clock.now());
    expect(summary.counts.gone_after_call).toBe(1);
    // Staff put it back: the next recheck closes it.
    fake.upsert(appointmentRow(85));
    clock.advance(61 * MIN);
    expect((await runDue(localCheckStore, reader, clock.now())).counts.closed_fixed).toBe(1);
  });

  it("reads several bookings one after another, never two at once", async () => {
    const { clock, fake, reader } = setup();
    for (const n of [85, 86, 87]) {
      fake.upsert(appointmentRow(n));
      await saveCheck(booking({ callId: `call_${n}`, ref: String(n), forSeq: n }));
    }
    clock.advance(3 * MIN);
    const summary = await runDue(localCheckStore, reader, clock.now());
    expect(summary.read).toBe(3);
    const times = fake.requests.map((r) => r.atMs);
    // The reader's gate spaces requests at least 5 s apart on the fake clock.
    for (let i = 1; i < times.length; i += 1) expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(5000);
  });

  it("reports a corrupt file and still runs the others", async () => {
    const { clock, fake, reader } = setup();
    fake.upsert(appointmentRow(85));
    await saveCheck(booking());
    const dir = path.join(root, "home", "checks");
    fs.writeFileSync(path.join(dir, "call_bad-9.json"), "nope", { mode: 0o600 });
    clock.advance(3 * MIN);
    const summary = await runDue(localCheckStore, reader, clock.now());
    expect(summary.read).toBe(1);
    expect(summary.problems.map((p) => p.file)).toEqual(["call_bad-9.json"]);
    expect(summary.counts.on_schedule).toBe(1);
    expect(fs.readFileSync(path.join(dir, "call_bad-9.json"), "utf8")).toBe("nope");
  });

  it("leaves a check as it was when the reader breaks its contract", async () => {
    const { clock, reader } = setup();
    await saveCheck(booking());
    clock.advance(3 * MIN);
    const broken = { ...reader, readById: () => Promise.reject(new Error("boom CANARY")) };
    const summary = await runDue(localCheckStore, broken, clock.now());
    expect(summary.errors).toEqual([{ callId: "call_1", forSeq: 3, message: expect.not.stringContaining("CANARY") }]);
    expect(summary.counts.awaiting_settle).toBe(1);
    expect((await listChecks()).checks[0].reads).toEqual([]);
  });

  it("counts by state over an empty store", async () => {
    const { clock, reader } = setup();
    const summary = await runDue(localCheckStore, reader, clock.now());
    expect(Object.values(summary.counts).every((n) => n === 0)).toBe(true);
    expect(summary.read).toBe(0);
  });
});

describe("runDue with a clock, and the visit day", () => {
  it("reads the clock for each check, so a retry deadline counts from that check's own time", async () => {
    const { clock, fake, reader } = setup();
    fake.setOfficeOffline(true);
    await saveCheck(booking({ forSeq: 3, ref: "85" }));
    await saveCheck(booking({ forSeq: 4, ref: "86" }));
    clock.advance(3 * MIN);
    let t = clock.now();
    await runDue(localCheckStore, reader, () => (t += 1_000));
    const a = (await loadCheck("call_1", 3)) as CheckFile;
    const b = (await loadCheck("call_1", 4)) as CheckFile;
    expect(b.retry!.nextAtMs).toBeGreaterThan(a.retry!.nextAtMs);
  });

  it("closes a retry that falls due after the visit day ended, without a read", async () => {
    const { fake, reader } = setup();
    // Visit day 2027-01-20 Pacific. The retry was set for 00:00:30 the next day, Pacific (08:00:30Z on the 21st).
    const retryAt = Date.UTC(2027, 0, 21, 8, 0, 30);
    const f: CheckFile = { ...booking({ visitDate: "2027-01-20" }), state: "read_failed", failures: 1, retry: { attempts: 1, nextAtMs: retryAt, kind: "first", resume: "awaiting_settle" } };
    await saveCheck(f);
    const summary = await runDue(localCheckStore, reader, retryAt + 1_000);
    expect(summary.read).toBe(0);
    expect(fake.requests).toHaveLength(0);
    const after = (await loadCheck("call_1", 3)) as CheckFile;
    expect(after.state).toBe("read_failed");
    expect(after.retry).toBeNull();
    expect(dueOf(after)).toBeNull();
  });
});

describe("runDue and the keys stamp", () => {
  it("stamps the absent samples with the keys they were read under", async () => {
    const { clock, reader } = setup();
    await saveCheck(booking());
    clock.advance(3 * MIN);
    await runDue(localCheckStore, reader, clock.now(), { keysStamp: "A" });
    const f = (await loadCheck("call_1", 3)) as CheckFile;
    expect(f.state).toBe("pending");
    expect(f.absentKeys).toBe("A");
    expect(f.testDb).toBeUndefined();
  });

  it("decides at the first read whether a check belongs to the shared test database, and never changes it", async () => {
    const { clock, reader } = setup();
    await saveCheck(booking());
    clock.advance(3 * MIN);
    await runDue(localCheckStore, reader, clock.now(), { keysStamp: "A", testDatabase: true });
    expect(((await loadCheck("call_1", 3)) as CheckFile).testDb).toBe(true);
    clock.advance(MIN);
    await runDue(localCheckStore, reader, clock.now(), { keysStamp: "B", testDatabase: false });
    expect(((await loadCheck("call_1", 3)) as CheckFile).testDb).toBe(true);
  });

  it("a read that could not be made decides nothing: after a switch to clinic keys the check is not a test database check", async () => {
    const { clock, fake, reader } = setup();
    fake.upsert(appointmentRow(85));
    fake.setOfficeOffline(true);
    await saveCheck(booking());
    clock.advance(3 * MIN);
    await runDue(localCheckStore, reader, clock.now(), { keysStamp: "TEST", testDatabase: true });
    const failed = (await loadCheck("call_1", 3)) as CheckFile;
    expect(failed.reads[0].outcome).toBe("could_not_read");
    expect(failed.testDb).toBeUndefined();
    expect(failed.readsTestDb).toBeUndefined();
    fake.setOfficeOffline(false);
    clock.advance(10 * MIN);
    await runDue(localCheckStore, reader, clock.now(), { keysStamp: "CLINIC", testDatabase: false });
    const after = (await loadCheck("call_1", 3)) as CheckFile;
    expect(after.state).toBe("on_schedule");
    expect(after.testDb).toBe(false);
    expect(after.readsTestDb).toEqual([{ readAtMs: after.reads.at(-1)!.readAtMs, testDb: false }]);
  });

  it("marks each conclusive read with the keys that made it, and keeps the check's own decision", async () => {
    const { clock, fake, reader } = setup();
    fake.upsert(appointmentRow(85));
    await saveCheck(booking({ visitDate: MORNING }));
    clock.advance(3 * MIN);
    await runDue(localCheckStore, reader, clock.now(), { keysStamp: "TEST", testDatabase: true });
    const first = (await loadCheck("call_1", 3)) as CheckFile;
    expect(first.testDb).toBe(true);
    // A later read (the morning read) under clinic keys is marked false; the check stays a test database check.
    await saveCheck({ ...first, morningAtMs: clock.now() + MIN, state: "on_schedule" });
    clock.advance(2 * MIN);
    await runDue(localCheckStore, reader, clock.now(), { keysStamp: "CLINIC", testDatabase: false });
    const after = (await loadCheck("call_1", 3)) as CheckFile;
    expect(after.testDb).toBe(true);
    expect(after.readsTestDb?.map((m) => m.testDb)).toEqual([true, false]);
  });

  it("makes a ghost from two samples under the same keys", async () => {
    const { clock, reader } = setup();
    await saveCheck(booking());
    clock.advance(3 * MIN);
    await runDue(localCheckStore, reader, clock.now(), { keysStamp: "A" });
    clock.advance(31_000);
    await runDue(localCheckStore, reader, clock.now(), { keysStamp: "A" });
    expect(await stateOf()).toBe("ghost");
  });

  it("does not make a ghost from samples read under two different keys: the first sample is dropped, the check starts again", async () => {
    const { clock, reader } = setup();
    await saveCheck(booking());
    clock.advance(3 * MIN);
    await runDue(localCheckStore, reader, clock.now(), { keysStamp: "A" });
    clock.advance(31_000);
    await runDue(localCheckStore, reader, clock.now(), { keysStamp: "B" });
    const f = (await loadCheck("call_1", 3)) as CheckFile;
    expect(f.state).toBe("pending");
    expect(f.absentSamples).toHaveLength(1);
    expect(f.absentKeys).toBe("B");
    expect(f.history.some((h) => h.why === "keys_changed" && h.to === "awaiting_settle")).toBe(true);
    // The new pair's own second sample, 30 s later, is what makes the ghost.
    clock.advance(31_000);
    await runDue(localCheckStore, reader, clock.now(), { keysStamp: "B" });
    expect(await stateOf()).toBe("ghost");
  });

  it("sends a check back to awaiting_settle when its retry was waiting on a second sample", async () => {
    const { clock, reader } = setup();
    const waiting = { ...booking(), state: "read_failed" as const, absentSamples: [START + 3 * MIN], absentKeys: "A", retry: { attempts: 1, nextAtMs: START + 100 * MIN, kind: "confirm" as const, resume: "pending" as const } };
    await saveCheck(waiting);
    clock.advance(3 * MIN);
    await runDue(localCheckStore, reader, clock.now(), { keysStamp: "B" });
    const f = (await loadCheck("call_1", 3)) as CheckFile;
    expect(f.absentSamples).toEqual([]);
    expect(f.retry).toMatchObject({ resume: "awaiting_settle", kind: "first" });
  });

  it("leaves a settled check alone, samples and all", async () => {
    const { clock, reader } = setup();
    const ghost: CheckFile = { ...booking(), state: "ghost", absentSamples: [START + 1, START + 40_000], absentKeys: "A", lastReadAtMs: START + 40_000, morningAtMs: null, recheckUntilMs: null };
    await saveCheck(ghost);
    clock.advance(3 * MIN);
    await runDue(localCheckStore, reader, clock.now(), { keysStamp: "B" });
    const f = (await loadCheck("call_1", 3)) as CheckFile;
    expect(f.state).toBe("ghost");
    expect(f.absentSamples).toEqual(ghost.absentSamples);
    expect(f.absentKeys).toBe("A");
  });

  it("treats an old file with samples and no stamp as an unknown pair, and still loads it", async () => {
    const { clock, reader } = setup();
    const old = { ...booking(), state: "pending" as const, absentSamples: [START + 3 * MIN], lastReadAtMs: START + 3 * MIN };
    await saveCheck(old);
    expect(((await loadCheck("call_1", 3)) as CheckFile).absentKeys).toBeUndefined();
    clock.advance(4 * MIN);
    await runDue(localCheckStore, reader, clock.now(), { keysStamp: "A" });
    const f = (await loadCheck("call_1", 3)) as CheckFile;
    expect(f.state).toBe("pending");
    expect(f.absentSamples).toHaveLength(1);
  });

  it("makes no change when no stamp is given", async () => {
    const { clock, reader } = setup();
    await saveCheck(booking());
    clock.advance(3 * MIN);
    await runDue(localCheckStore, reader, clock.now());
    expect(((await loadCheck("call_1", 3)) as CheckFile).absentKeys).toBeUndefined();
  });
});

describe("runDue and shouldStop", () => {
  it("makes no read once it says stop, and leaves the checks it did not reach as they were", async () => {
    const { clock, fake, reader } = setup();
    fake.upsert(appointmentRow(85));
    fake.upsert(appointmentRow(86));
    await saveCheck(booking());
    await saveCheck(booking({ callId: "call_2", ref: "86" }));
    clock.advance(3 * MIN);
    let asked = 0;
    const summary = await runDue(localCheckStore, reader, clock.now(), { shouldStop: () => ++asked > 2 });
    expect(summary.read).toBe(1);
    expect(fake.requests).toHaveLength(1);
    expect(await stateOf("call_2")).toBe("awaiting_settle");
  });

  it("makes no read at all when it says stop at once", async () => {
    const { clock, fake, reader } = setup();
    await saveCheck(booking());
    clock.advance(3 * MIN);
    const summary = await runDue(localCheckStore, reader, clock.now(), { shouldStop: async () => true });
    expect(summary.read).toBe(0);
    expect(fake.requests).toHaveLength(0);
  });
});
