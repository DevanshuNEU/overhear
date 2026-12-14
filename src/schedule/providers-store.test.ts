// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScheduleProviders } from "@/report/schema";
import { readOpenDentalKeysStamp, writeOpenDentalKeys } from "./opendental/keys";
import { forgetProviders, loadProviders, nextStored, sameProviders, saveProviders } from "./providers-store";
import { CheckStoreError, checksDir, listChecks } from "./store";

let root: string;
let home: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "overhear-providers-store-")));
  home = path.join(root, "home");
  vi.stubEnv("OVERHEAR_HOME", home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

const file = () => path.join(checksDir(), "providers.json");
const list = (...ids: string[]): ScheduleProviders => ({ v: 1, status: "read", list: ids.map((id) => ({ id, names: [`Dr. P${id}`] })) });
const failed: ScheduleProviders = { v: 1, status: "could_not_read", reason: "network" };

describe("the providers file", () => {
  it("reads back what was written, at 0600 in the checks folder", async () => {
    const entry = nextStored(null, list("3", "4"), 1_000);
    await saveProviders(entry);
    expect(await loadProviders()).toEqual(entry);
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600);
    expect(fs.statSync(checksDir()).mode & 0o777).toBe(0o700);
  });

  it("is none before anything was read", async () => {
    expect(await loadProviders()).toBeNull();
  });

  it("counts a bad file as never read: not JSON, wrong shape, extra keys", async () => {
    await saveProviders(nextStored(null, list("3"), 1_000));
    for (const text of ["{not json", "[]", JSON.stringify({ v: 2 }), JSON.stringify({ ...nextStored(null, list("3"), 1), extra: 1 }), JSON.stringify({ v: 1, readAtMs: 1, result: { v: 1, status: "read", list: [{ id: "3", names: [] }, { id: "3", names: [] }] }, failures: 0 })]) {
      fs.writeFileSync(file(), text, { mode: 0o600 });
      expect(await loadProviders()).toBeNull();
    }
  });

  it("counts a file that is not 0600 as never read", async () => {
    await saveProviders(nextStored(null, list("3"), 1_000));
    fs.chmodSync(file(), 0o644);
    expect(await loadProviders()).toBeNull();
  });

  it("refuses a folder inside a git repository, writing nothing", async () => {
    const repo = path.join(root, "repo");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    vi.stubEnv("OVERHEAR_HOME", path.join(repo, "home"));
    await expect(saveProviders(nextStored(null, list("3"), 1_000))).rejects.toBeInstanceOf(CheckStoreError);
    await expect(loadProviders()).rejects.toBeInstanceOf(CheckStoreError);
    expect(fs.existsSync(path.join(repo, "home"))).toBe(false);
  });

  it("does not show up as a check", async () => {
    await saveProviders(nextStored(null, list("3"), 1_000));
    expect(await listChecks()).toEqual({ checks: [], problems: [] });
  });

  it("forget removes the file, and is fine when there is none", async () => {
    await forgetProviders();
    await saveProviders(nextStored(null, list("3"), 1_000));
    await forgetProviders();
    expect(fs.existsSync(file())).toBe(false);
    expect(await loadProviders()).toBeNull();
  });
});

describe("nextStored", () => {
  it("keeps the last good list through a failure, and counts failures", () => {
    const first = nextStored(null, list("3"), 1_000);
    const second = nextStored(first, failed, 2_000);
    expect(second).toMatchObject({ readAtMs: 2_000, result: failed, good: list("3"), goodAtMs: 1_000, failures: 1 });
    expect(nextStored(second, failed, 3_000).failures).toBe(2);
    expect(nextStored(second, list("3"), 4_000).failures).toBe(0);
  });

  it("keeps goodAtMs when a refresh reads the same list, and moves it when the list changed", () => {
    const first = nextStored(null, list("3"), 1_000);
    expect(nextStored(first, list("3"), 9_000)).toMatchObject({ readAtMs: 9_000, goodAtMs: 1_000 });
    expect(nextStored(first, list("3", "4"), 9_000)).toMatchObject({ readAtMs: 9_000, goodAtMs: 9_000 });
  });

  it("has no good list when the first read failed", () => {
    const entry = nextStored(null, failed, 1_000);
    expect(entry.good).toBeUndefined();
    expect(entry.goodAtMs).toBeUndefined();
  });
});

describe("the file on disk", () => {
  it("is compact, and leaves out the result when it is the good list", async () => {
    const entry = nextStored(null, list("3", "4"), 1_000, "stamp");
    await saveProviders(entry);
    const text = fs.readFileSync(file(), "utf8");
    expect(text.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(text)).not.toHaveProperty("result");
    expect(await loadProviders()).toEqual(entry);
    // A failed refresh keeps the result, since it differs from the good list.
    const failedEntry = nextStored(entry, failed, 2_000, "stamp");
    await saveProviders(failedEntry);
    expect(JSON.parse(fs.readFileSync(file(), "utf8"))).toHaveProperty("result");
    expect(await loadProviders()).toEqual(failedEntry);
  });

  it("counts a file with neither a result nor a good list as never read", async () => {
    await saveProviders(nextStored(null, list("3"), 1_000));
    fs.writeFileSync(file(), JSON.stringify({ v: 1, readAtMs: 1, failures: 0 }), { mode: 0o600 });
    expect(await loadProviders()).toBeNull();
  });
});

describe("sameProviders", () => {
  it("ignores the order of the list, not its content", () => {
    expect(sameProviders(list("3", "4"), list("4", "3"))).toBe(true);
    expect(sameProviders(list("3", "4"), list("3"))).toBe(false);
    expect(sameProviders(failed, failed)).toBe(true);
    expect(sameProviders(failed, list("3"))).toBe(false);
  });
  it("keeps goodAtMs through a reorder", () => {
    const first = nextStored(null, list("3", "4"), 1_000);
    expect(nextStored(first, list("4", "3"), 9_000).goodAtMs).toBe(1_000);
  });
});

describe("readOpenDentalKeysStamp", () => {
  it("is null with no keys, changes when the keys are written again, and holds no key", async () => {
    expect(await readOpenDentalKeysStamp()).toBeNull();
    await writeOpenDentalKeys({ developerKey: "devSECRETkey1", customerKey: "custSECRETkey1" });
    const a = await readOpenDentalKeysStamp();
    expect(a).toMatch(/^\d+\.\d+$/);
    expect(a).not.toContain("SECRET");
    await new Promise((r) => setTimeout(r, 5));
    await writeOpenDentalKeys({ developerKey: "devSECRETkey2", customerKey: "custSECRETkey2" });
    expect(await readOpenDentalKeysStamp()).not.toBe(a);
  });
});
