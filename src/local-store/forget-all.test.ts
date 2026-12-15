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
import { resetTickForTests, scheduleTick } from "@/local-schedule/tick";
import { writeKey } from "@/pull/key-store";
import { pulledReports } from "@/pull/pull";
import type { CallReport } from "@/report/schema";
import { createOpenDentalReader, gateCountForTests, resetGatesForTests } from "@/schedule/opendental/client";
import { appointmentRow, createFakeOpenDental } from "@/schedule/opendental/fake";
import { writeOpenDentalKeys } from "@/schedule/opendental/keys";
import { checksDir, listChecks, localCheckStore } from "@/schedule/store";
import { removeEverything } from "./forget-all";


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
