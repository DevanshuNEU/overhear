// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScheduleProviders } from "@/report/schema";
import { forgetProviders, loadProviders, nextStored, saveProviders } from "./providers-store";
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
