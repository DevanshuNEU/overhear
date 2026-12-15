// @vitest-environment node
// removeEverything: every file Overhear saved goes, nothing else does, memory is emptied, and a schedule tick that was reading
// when it ran cannot write a check back. Real stores in a temporary OVERHEAR_HOME.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { analyzeRetellCall } from "@/engine/analyze";
import { ev, type ItemSpec } from "@/engine/testing/build";
import { toRetell } from "@/engine/testing/retell";
import { localRecheckState } from "@/callbacks/local-recheck";
import { appendDeskEvent } from "@/callbacks/store";
import { addProblem, hasFiles } from "@/files/store";
import { kickScheduleTick, resetTickForTests, scheduleTick, whenTickIdle } from "@/local-schedule/tick";
import { parseCase } from "@/engine/eval/case";
import { pinIdFor } from "@/pinned/pin-id";
import { savePin } from "@/pinned/store";
import { writeKey } from "@/pull/key-store";
import { pulledReports } from "@/pull/pull";
import type { CallReport } from "@/report/schema";
import { createOpenDentalReader, gateCountForTests, resetGatesForTests } from "@/schedule/opendental/client";
import { appointmentRow, createFakeOpenDental } from "@/schedule/opendental/fake";
import { writeOpenDentalKeys } from "@/schedule/opendental/keys";
import { checksDir, listChecks, localCheckStore } from "@/schedule/store";
import { removeEverything } from "./forget-all";
import { finishRemoval, startRemoval } from "./removal-epoch";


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
let home: string;

beforeEach(() => {
  resetGatesForTests();
  resetTickForTests();
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "overhear-forget-")));
  home = path.join(root, "home");
  fs.mkdirSync(home, { mode: 0o700 });
  vi.stubEnv("OVERHEAR_HOME", home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

const write = (rel: string, text = "{}\n") => {
  const file = path.join(home, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, text, { mode: 0o600 });
};
const names = (rel = "") => fs.readdirSync(path.join(home, rel)).sort();

/** One of every kind of file Overhear writes, plus files that are not its own. */
async function fillHome() {
  await writeKey("retell-key-value");
  await writeOpenDentalKeys({ developerKey: "dev-key-value", customerKey: "cust-key-value" });
  write("config.json.bak", "not ours");
  write("notes.txt", "mine");
  write("policy.json", "{}");
  write("checks/call_a-1.json");
  write("checks/providers.json");
  write("checks/.call_a-1.json.0123456789abcdef.tmp");
  write("callbacks/call_a.booked_on_schedule.0.json");
  write("pinned/pin-abc.json");
  write("pinned/.pin-abc.json.0123456789abcdef.tmp");
  write(".config.json.0123456789abcdef.tmp", "a temp with a key");
}

describe("removeEverything", () => {
  it("removes every group and every file Overhear wrote", async () => {
    await fillHome();
    const out = await removeEverything();
    expect(out.failed).toEqual([]);
    expect(out.removed.sort()).toEqual(["call_backs", "checks", "kept_tests", "open_dental_keys", "retell_key"]);
    expect(names()).toEqual(["config.json.bak", "notes.txt", "policy.json"]);
  });

  it("works through a real call-back mark and a real check file", async () => {
    await appendDeskEvent("call_a:booked_on_schedule:0", { type: "claimed", atMs: 1 });
    await enrollOne();
    expect(names("callbacks")).toHaveLength(1);
    expect(names("checks").filter((n) => n !== "providers.json")).toHaveLength(1);
    const out = await removeEverything();
    expect(out.removed.sort()).toEqual(["call_backs", "checks"]);
    expect(names()).toEqual([]);
  });

  it("leaves an unrelated file in the home folder, and in the folders it empties, untouched", async () => {
    await fillHome();
    write("checks/mine.txt", "keep");
    write("callbacks/readme.md", "keep");
    write("pinned/pin-note.txt", "keep");
    await removeEverything();
    expect(fs.readFileSync(path.join(home, "notes.txt"), "utf8")).toBe("mine");
    expect(fs.readFileSync(path.join(home, "policy.json"), "utf8")).toBe("{}");
    expect(names("checks")).toEqual(["mine.txt"]);
    expect(names("callbacks")).toEqual(["readme.md"]);
    expect(names("pinned")).toEqual(["pin-note.txt"]);
  });

  it("leaves the first-run state: a second removal changes nothing and says nothing was held", async () => {
    await fillHome();
    await removeEverything();
    expect(await removeEverything()).toEqual({ removed: [], failed: [] });
    expect(fs.existsSync(path.join(home, "checks"))).toBe(false);
  });

  it("works when there is no Overhear folder at all", async () => {
    fs.rmSync(home, { recursive: true });
    expect(await removeEverything()).toEqual({ removed: [], failed: [] });
  });

  it("works on a folder whose mode has loosened", async () => {
    await fillHome();
    fs.chmodSync(path.join(home, "checks"), 0o755);
    const out = await removeEverything();
    expect(out.failed).toEqual([]);
    expect(fs.existsSync(path.join(home, "checks"))).toBe(false);
  });

  it("refuses a symlinked folder: reports it, follows nothing, still removes the rest", async () => {
    const elsewhere = path.join(root, "elsewhere");
    fs.mkdirSync(elsewhere, { mode: 0o700 });
    fs.writeFileSync(path.join(elsewhere, "call_z-1.json"), "{}", { mode: 0o600 });
    await fillHome();
    fs.rmSync(path.join(home, "checks"), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(home, "checks"));
    const out = await removeEverything();
    expect(out.failed).toEqual(["checks"]);
    expect(out.removed.sort()).toEqual(["call_backs", "kept_tests", "open_dental_keys", "retell_key"]);
    expect(names("../elsewhere")).toEqual(["call_z-1.json"]);
    expect(fs.lstatSync(path.join(home, "checks")).isSymbolicLink()).toBe(true);
  });

  it("refuses a symlinked home folder and removes nothing behind it", async () => {
    await fillHome();
    const link = path.join(root, "link");
    fs.symlinkSync(home, link);
    vi.stubEnv("OVERHEAR_HOME", link);
    const out = await removeEverything();
    expect(out.removed).toEqual([]);
    expect(out.failed.length).toBeGreaterThan(0);
    expect(names()).toContain("config.json");
    expect(names("checks")).toContain("call_a-1.json");
  });

  it("reports a folder planted where a file of its own should be, and goes on", async () => {
    await fillHome();
    fs.mkdirSync(path.join(home, "checks", "call_b-2.json"));
    const out = await removeEverything();
    expect(out.failed).toEqual(["checks"]);
    expect(names("checks")).toEqual(["call_b-2.json"]);
    expect(out.removed).toContain("kept_tests");
  });

  it("never puts a path or a key in its answer", async () => {
    await fillHome();
    const text = JSON.stringify(await removeEverything());
    for (const bad of [home, "retell-key-value", "dev-key-value", "cust-key-value", "/"]) expect(text).not.toContain(bad);
  });

  it("empties memory: pulls, the Files page, the recheck cache and the pacing gates", async () => {
    const g = globalThis as unknown as Record<string, unknown>;
    g.__overhearPulls = {
      pulls: new Map(),
      calls: new Map([["call_local", { outcome: { kind: "report", report: makeReport() } }]]),
      limiter: undefined,
      fetching: new Map(),
      missing: new Set(["x"]),
      epoch: 0,
    };
    expect(pulledReports()).toHaveLength(1);
    addProblem("a.json", "not_json" as never);
    expect(hasFiles()).toBe(true);
    const before = localRecheckState();
    createOpenDentalReader({ keys: KEYS, fetch: createFakeOpenDental({ ...KEYS }).fetch });
    expect(gateCountForTests()).toBeGreaterThan(0);

    await removeEverything();

    expect(pulledReports()).toEqual([]);
    expect(hasFiles()).toBe(false);
    expect(localRecheckState()).not.toBe(before);
    expect(gateCountForTests()).toBe(0);
  });
});

async function enrollOne() {
  const fake = createFakeOpenDental({ now: () => DUE, ...KEYS });
  await scheduleTick({
    reports: () => [makeReport()],
    keys: async () => KEYS,
    reader: (keys) => createOpenDentalReader({ keys, fetch: fake.fetch, now: () => DUE, sleep: async () => undefined, minGapMs: 0, maxAttempts: 1 }),
    now: () => END + 10_000,
  });
}

describe("a tick that is reading when everything is removed", () => {
  it("cannot write a check back", async () => {
    const fake = createFakeOpenDental({ now: () => DUE, ...KEYS });
    fake.upsert(appointmentRow(Number(REF), { ProvNum: 3, AptDateTime: "2026-12-14 11:00:00 -08:00" }));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const saved: string[] = [];
    const store = { list: () => localCheckStore.list(), save: async (f: Parameters<typeof localCheckStore.save>[0]) => { saved.push(f.callId); await localCheckStore.save(f); } };

    const tick = scheduleTick({
      store,
      reports: () => [makeReport()],
      keys: async () => {
        await gate;
        return KEYS;
      },
      reader: (keys) => createOpenDentalReader({ keys, fetch: fake.fetch, now: () => DUE, sleep: async () => undefined, minGapMs: 0, maxAttempts: 1 }),
      now: () => END + 10_000,
    });
    await new Promise((r) => setImmediate(r));
    const removal = removeEverything();
    release();
    await tick;
    await removal;

    expect(saved).toEqual([]);
    expect(fs.existsSync(checksDir()) ? fs.readdirSync(checksDir()) : []).toEqual([]);
    expect((await listChecks()).checks).toEqual([]);
  });

  it("saves again for a tick that starts after the removal", async () => {
    await removeEverything();
    await enrollOne();
    expect((await listChecks()).checks).toHaveLength(1);
  });
});

describe("a tick kicked while everything is being removed", () => {
  it("does not start, and no file is left after the removal", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "1");
    await writeOpenDentalKeys({ developerKey: "dev-key-value", customerKey: "cust-key-value" });
    const fake = createFakeOpenDental({ now: () => DUE, developerKey: "dev-key-value", customerKey: "cust-key-value" });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const reader = (keys: { developerKey: string; customerKey: string }) => createOpenDentalReader({ keys, fetch: fake.fetch, now: () => DUE, sleep: async () => undefined, minGapMs: 0, maxAttempts: 1 });
    const t1 = scheduleTick({
      reports: () => [makeReport()],
      keys: async () => {
        await gate;
        return KEYS;
      },
      reader,
      now: () => END + 10_000,
    });
    await new Promise((r) => setImmediate(r));
    const removal = removeEverything();
    // The removal waits for the first tick. A kick now (a pull poll, a page load) must not start a second one.
    const t2 = await scheduleTick({ reports: () => [makeReport()], reader, now: () => END + 40_000 });
    expect(t2).toMatchObject({ ran: false, why: "busy" });
    kickScheduleTick({ reports: () => [makeReport()], reader, now: () => END + 40_000 });
    release();
    await t1;
    const out = await removal;
    await whenTickIdle();
    expect(out.failed).toEqual([]);
    expect(fs.existsSync(path.join(home, "checks"))).toBe(false);
    expect(fs.existsSync(path.join(home, "opendental.json"))).toBe(false);
    resetTickForTests();
  });
});

describe("while a removal is running", () => {
  it("no tick starts, even when none is running; one starts again once it ends", async () => {
    const fake = createFakeOpenDental({ now: () => DUE, ...KEYS });
    const deps = {
      reports: () => [makeReport()],
      keys: async () => KEYS,
      reader: (keys: typeof KEYS) => createOpenDentalReader({ keys, fetch: fake.fetch, now: () => DUE, sleep: async () => undefined, minGapMs: 0, maxAttempts: 1 }),
      now: () => END + 10_000,
    };
    startRemoval();
    expect(await scheduleTick(deps)).toMatchObject({ ran: false, why: "busy" });
    expect(fs.existsSync(path.join(home, "checks"))).toBe(false);
    finishRemoval();
    expect(await scheduleTick(deps)).toMatchObject({ ran: true });
    expect((await listChecks()).checks).toHaveLength(1);
  });
});

describe("what runs before the removal cannot write after it", () => {
  it("a call-back mark already queued writes nothing", async () => {
    const mark = appendDeskEvent("call_a:booked_on_schedule:0", { type: "claimed", atMs: 1 });
    const removal = removeEverything();
    await expect(mark).rejects.toMatchObject({ code: "removed" });
    await removal;
    expect(fs.existsSync(path.join(home, "callbacks"))).toBe(false);
  });

  it("a pin save already queued writes nothing", async () => {
    const callId = "call_8f2a9c";
    const pin = parseCase({
      schemaVersion: 1,
      id: pinIdFor(callId),
      source: "real",
      independent: false,
      platform: "retell",
      locked: true,
      label: { by: "you", at: "2026-11-08T10:15:00-05:00" },
      tz: "America/New_York",
      pin: { callId, agentId: "agent_1", agentVersion: "3", pinnedWith: "0.1.0" },
      expect: { verdict: "failed", contracts: { transfer_kept: "violated" } },
      record: { call_id: callId, agent_id: "agent_1", transcript_with_tool_calls: [{ role: "agent", content: "hello" }] },
    });
    const save = savePin(pin);
    const removal = removeEverything();
    await expect(save).rejects.toMatchObject({ code: "removed" });
    await removal;
    expect(fs.existsSync(path.join(home, "pinned"))).toBe(false);
    // Once the removal is over, a new save works.
    await expect(savePin(pin)).resolves.toEqual({ id: pinIdFor(callId) });
  });

  it("a mark made after the removal is kept", async () => {
    await removeEverything();
    await appendDeskEvent("call_a:booked_on_schedule:0", { type: "claimed", atMs: 1 });
    expect(names("callbacks")).toHaveLength(1);
  });
});

describe("the home folder guard", () => {
  it("removes nothing when the home folder is inside a git repository, and reports every group failed", async () => {
    const repo = path.join(root, "repo");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    home = path.join(repo, "home");
    fs.mkdirSync(home, { mode: 0o700 });
    vi.stubEnv("OVERHEAR_HOME", home);
    write("config.json");
    write("opendental.json");
    write("checks/call_a-1.json");
    write("pinned/pin-abc.json");
    const out = await removeEverything();
    expect(out.removed).toEqual([]);
    expect(out.failed.sort()).toEqual(["call_backs", "checks", "kept_tests", "open_dental_keys", "retell_key"]);
    expect(names()).toEqual(["checks", "config.json", "opendental.json", "pinned"]);
    expect(names("checks")).toEqual(["call_a-1.json"]);
  });

  it("removes nothing when the home folder is open to other users", async () => {
    await fillHome();
    fs.chmodSync(home, 0o750);
    const out = await removeEverything();
    expect(out.removed).toEqual([]);
    expect(out.failed).toHaveLength(5);
    expect(names()).toContain("config.json");
    expect(names("checks")).toContain("call_a-1.json");
  });

  it("leaves a folder planted under a key file's name, and unlinks a symlink under it without following it", async () => {
    await fillHome();
    fs.rmSync(path.join(home, "config.json"));
    fs.mkdirSync(path.join(home, "config.json"));
    const target = path.join(root, "target.txt");
    fs.writeFileSync(target, "mine");
    fs.rmSync(path.join(home, "opendental.json"));
    fs.symlinkSync(target, path.join(home, "opendental.json"));
    const out = await removeEverything();
    expect(out.failed).toEqual(["retell_key"]);
    expect(out.removed).toContain("open_dental_keys");
    expect(fs.statSync(path.join(home, "config.json")).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(home, "opendental.json"))).toBe(false);
    expect(fs.readFileSync(target, "utf8")).toBe("mine");
  });

  it("leaves a file that is not this user's alone", async () => {
    await fillHome();
    const uid = process.getuid?.();
    if (uid === undefined) return;
    // Another user's file cannot be made without root, so make this process look like another user to the file check only.
    const real = fs.promises.lstat;
    const spy = vi.spyOn(fs.promises, "lstat").mockImplementation(async (p, o) => {
      const st = await real(p as string, o as never);
      return String(p).endsWith("config.json") ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: uid + 1 }) : st;
    });
    try {
      const out = await removeEverything();
      expect(out.failed).toEqual(["retell_key"]);
    } finally {
      spy.mockRestore();
    }
    expect(fs.existsSync(path.join(home, "config.json"))).toBe(true);
  });
});

describe("temp files that are not Overhear's", () => {
  it("survive in every folder, while Overhear's own temp files go", async () => {
    await fillHome();
    const foreign = ".notes.json.0123456789abcdef.tmp";
    for (const dir of ["checks", "callbacks", "pinned"]) write(`${dir}/${foreign}`, "keep");
    write(".notes.json.0123456789abcdef.tmp", "keep");
    // Another store's temp name in this store's folder is not this store's either.
    write("pinned/.call_a-1.json.0123456789abcdef.tmp", "keep");
    write("checks/.pin-abc.json.0123456789abcdef.tmp", "keep");
    write("callbacks/.providers.json.0123456789abcdef.tmp", "keep");
    const out = await removeEverything();
    expect(out.failed).toEqual([]);
    expect(names("checks")).toEqual([foreign, ".pin-abc.json.0123456789abcdef.tmp"]);
    expect(names("callbacks")).toEqual([foreign, ".providers.json.0123456789abcdef.tmp"]);
    expect(names("pinned")).toEqual([".call_a-1.json.0123456789abcdef.tmp", foreign]);
    expect(names()).toContain(foreign);
  });

  it("a providers temp file goes with the checks", async () => {
    write("checks/.providers.json.0123456789abcdef.tmp");
    write("callbacks/.call_a.booked_on_schedule.0.json.0123456789abcdef.tmp");
    expect((await removeEverything()).removed.sort()).toEqual(["call_backs", "checks"]);
    expect(names()).toEqual([]);
  });
});
