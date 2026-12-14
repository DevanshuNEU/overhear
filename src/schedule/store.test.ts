// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReadEvidence } from "./check-file";
import { newCheck, next } from "./lifecycle";
import { CheckStoreError, checksDir, fileNameFor, listChecks, loadCheck, saveCheck } from "./store";

let root: string;
let home: string;
let dir: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "overhear-check-store-")));
  home = path.join(root, "home");
  dir = path.join(home, "checks");
  vi.stubEnv("OVERHEAR_HOME", home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

const mode = (p: string) => fs.statSync(p).mode & 0o777;
const failure = async (run: () => Promise<unknown>) => (await run().catch((e: unknown) => e)) as Error;
const make = (callId = "call_1", forSeq = 3) =>
  newCheck({ callId, forSeq, ref: "85", practiceTz: "America/Los_Angeles", callEndMs: 1_800_000_000_000, settleMs: 120_000, visitDate: "2027-01-20", nowMs: 1_800_000_000_000 });

const read: ReadEvidence = {
  kind: "schedule_read",
  source: "opendental",
  via: "by_id",
  ref: "85",
  forSeq: 3,
  clock: "offset_unverified",
  readAtMs: 1_800_000_130_000,
  outcome: "found",
  reason: null,
  serverTimeMs: null,
  row: { id: "85", patientRef: "34", status: "Scheduled", active: true, startLocal: "2027-01-20 10:20:00", startOffsetMinutes: -480, createdAtMs: null, createdOffsetMinutes: null, changedAtMs: null, changedOffsetMinutes: null, providerId: null, operatory: null },
  history: { status: "not_read" },
};

describe("checksDir", () => {
  it("is checks/ inside OVERHEAR_HOME", () => {
    expect(checksDir()).toBe(dir);
    expect(checksDir({ OVERHEAR_HOME: "/x/y" })).toBe("/x/y/checks");
  });
});

describe("save and load", () => {
  it("round trips a check, with every read", async () => {
    const f = next(make(), { type: "read", evidence: read }, read.readAtMs).file;
    await saveCheck(f);
    expect(await loadCheck("call_1", 3)).toEqual(f);
    expect((await listChecks()).checks).toEqual([f]);
  });
  it("names the file <callId>-<forSeq>.json, 0600, in a 0700 folder", async () => {
    await saveCheck(make());
    expect(fileNameFor("call_1", 3)).toBe("call_1-3.json");
    expect(fs.readdirSync(dir)).toEqual(["call_1-3.json"]);
    expect(mode(path.join(dir, "call_1-3.json"))).toBe(0o600);
    expect(mode(dir)).toBe(0o700);
    expect(mode(home)).toBe(0o700);
  });
  it("replaces the file on a second save, leaving no temp file", async () => {
    await saveCheck(make());
    await saveCheck({ ...make(), state: "ghost" });
    expect(fs.readdirSync(dir)).toEqual(["call_1-3.json"]);
    expect((await loadCheck("call_1", 3))?.state).toBe("ghost");
  });
  it("replaces a planted symlink instead of writing through it", async () => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = path.join(root, "target.txt");
    fs.writeFileSync(target, "keep");
    fs.symlinkSync(target, path.join(dir, "call_1-3.json"));
    await saveCheck(make());
    expect(fs.readFileSync(target, "utf8")).toBe("keep");
    expect(fs.lstatSync(path.join(dir, "call_1-3.json")).isSymbolicLink()).toBe(false);
  });
  it("refuses an invalid check and writes nothing", async () => {
    const err = await failure(() => saveCheck({ ...make(), callId: "../evil" }));
    expect(err).toBeInstanceOf(CheckStoreError);
    expect((err as CheckStoreError).code).toBe("invalid_check");
    expect(fs.existsSync(dir)).toBe(false);
  });
  it("lists nothing, and creates nothing, when there is no folder", async () => {
    expect(await listChecks()).toEqual({ checks: [], problems: [] });
    expect(await loadCheck("call_1", 3)).toBeNull();
    expect(fs.existsSync(home)).toBe(false);
  });
  it("holds no transcript text and no note", async () => {
    await saveCheck(make());
    expect(fs.readFileSync(path.join(dir, "call_1-3.json"), "utf8")).not.toMatch(/transcript|note/i);
  });
});

describe("a folder inside a git repo", () => {
  it("is refused with its own code and fix, for save and for list", async () => {
    const repo = path.join(root, "repo");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    vi.stubEnv("OVERHEAR_HOME", path.join(repo, "home"));
    for (const run of [() => saveCheck(make()), () => listChecks()]) {
      const err = (await failure(run)) as CheckStoreError;
      expect(err).toBeInstanceOf(CheckStoreError);
      expect(err.code).toBe("in_repo");
      expect(err.message).toContain("Set OVERHEAR_HOME to a folder outside any git repository.");
    }
    expect(fs.existsSync(path.join(repo, "home"))).toBe(false);
  });
  it("is refused when OVERHEAR_HOME is a symlink into a repo", async () => {
    const repo = path.join(root, "repo");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.symlinkSync(repo, path.join(root, "link"));
    vi.stubEnv("OVERHEAR_HOME", path.join(root, "link", "home"));
    expect(((await failure(() => saveCheck(make()))) as CheckStoreError).code).toBe("in_repo");
  });
});

describe("a bad file", () => {
  const plant = (name: string, text: string, fileMode = 0o600) => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, name), text, { mode: fileMode });
    fs.chmodSync(path.join(dir, name), fileMode);
  };

  it("is reported, with the good ones still listed, and left on disk", async () => {
    await saveCheck(make("call_ok", 1));
    plant("call_bad-2.json", "{ not json CANARY-PHI");
    plant("call_shape-4.json", JSON.stringify({ version: 1, callId: "call_shape", forSeq: 4 }));
    plant("call_other-5.json", JSON.stringify(make("call_x", 5)));
    plant("call_open-6.json", JSON.stringify(make("call_open", 6)), 0o644);
    const listing = await listChecks();
    expect(listing.checks.map((c) => c.callId)).toEqual(["call_ok"]);
    expect(listing.problems.map((p) => p.file).sort()).toEqual(["call_bad-2.json", "call_open-6.json", "call_other-5.json", "call_shape-4.json"]);
    for (const p of listing.problems) expect(p.message).not.toMatch(/CANARY/);
    expect(listing.problems.find((p) => p.file === "call_bad-2.json")?.message).toBe("call_bad-2.json is not valid JSON.");
    expect(fs.readdirSync(dir)).toHaveLength(5);
  });
  it("is reported again on the next listing, and loadCheck throws for it", async () => {
    plant("call_bad-2.json", "nope");
    expect((await listChecks()).problems).toHaveLength(1);
    expect((await listChecks()).problems).toHaveLength(1);
    const err = (await failure(() => loadCheck("call_bad", 2))) as CheckStoreError;
    expect(err.code).toBe("invalid_check");
  });
  it("is not overwritten silently: a save of a good check replaces only its own name", async () => {
    plant("call_bad-2.json", "nope");
    await saveCheck(make("call_ok", 1));
    expect(fs.readFileSync(path.join(dir, "call_bad-2.json"), "utf8")).toBe("nope");
  });
  it("ignores files that are not checks", async () => {
    plant("notes.txt", "hello");
    expect(await listChecks()).toEqual({ checks: [], problems: [] });
  });
  it("refuses a folder that others can read", async () => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
    fs.chmodSync(dir, 0o755);
    expect(await failure(() => listChecks())).toBeInstanceOf(Error);
  });
});

describe("a long file name", () => {
  it("is named whole in a problem, and cut only in the sentence", async () => {
    await saveCheck(make("c".repeat(100), 3));
    const name = `${"c".repeat(100)}-3.json`;
    fs.writeFileSync(path.join(dir, name), "not json", { mode: 0o600 });
    const { problems } = await listChecks();
    expect(problems.map((p) => p.file)).toEqual([name]);
    expect(problems[0].message.length).toBeLessThan(name.length + 40);
    expect(problems[0].message).not.toContain(name);
  });
});
