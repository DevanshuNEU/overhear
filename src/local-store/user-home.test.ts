// @vitest-environment node
// OVERHEAR_HOME equal to the user's own home folder is refused by every writer and by "Remove everything", even when the folder is 0700
// and outside any git repository (where nothing else would stop ~/config.json from being unlinked).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeEverything } from "./forget-all";
import { ensurePrivateHome, refuseUserHome } from "./private-dir";
import { writeKey } from "@/pull/key-store";
import { writeOpenDentalKeys } from "@/schedule/opendental/keys";
import { openFolder } from "@/schedule/store";

let root: string;
let fakeHome: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "overhear-userhome-")));
  fakeHome = path.join(root, "me");
  fs.mkdirSync(fakeHome, { mode: 0o700 });
  fs.chmodSync(fakeHome, 0o700);
  vi.spyOn(os, "homedir").mockReturnValue(fakeHome);
  vi.stubEnv("OVERHEAR_HOME", fakeHome);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the user's home folder", () => {
  it("is refused by its path and by a symlink to it, and a folder of its own is not", async () => {
    await expect(refuseUserHome(fakeHome)).rejects.toThrow(/home folder/);
    const link = path.join(root, "link");
    fs.symlinkSync(fakeHome, link);
    await expect(refuseUserHome(link)).rejects.toThrow(/home folder/);
    const own = path.join(root, "own");
    fs.mkdirSync(own, { mode: 0o700 });
    await expect(refuseUserHome(own)).resolves.toBeUndefined();
    await expect(refuseUserHome(path.join(root, "missing"))).resolves.toBeUndefined();
  });

  it("is not made private by ensurePrivateHome, and nothing is written to it", async () => {
    await expect(ensurePrivateHome(fakeHome)).rejects.toThrow(/home folder/);
  });

  it("is refused by the Retell key writer, the Open Dental keys writer and the check store", async () => {
    await expect(writeKey("key_ABCDEF0123456789")).rejects.toThrow(/home folder/);
    await expect(writeOpenDentalKeys({ developerKey: "devKEY0123456789", customerKey: "custKEY0123456789" })).rejects.toThrow(/home folder/);
    await expect(openFolder("write")).rejects.toThrow(/home folder/);
    expect(fs.readdirSync(fakeHome)).toEqual([]);
  });

  it("is refused by Remove everything: nothing in it is unlinked and every group reports failed", async () => {
    for (const name of ["config.json", "opendental.json"]) fs.writeFileSync(path.join(fakeHome, name), "{}", { mode: 0o600 });
    fs.mkdirSync(path.join(fakeHome, "checks"), { mode: 0o700 });
    fs.writeFileSync(path.join(fakeHome, "checks", "call_a-1.json"), "{}", { mode: 0o600 });
    const out = await removeEverything();
    expect(out.removed).toEqual([]);
    expect(out.failed).toHaveLength(5);
    expect(fs.readdirSync(fakeHome).sort()).toEqual(["checks", "config.json", "opendental.json"]);
    expect(fs.existsSync(path.join(fakeHome, "checks", "call_a-1.json"))).toBe(true);
  });

  it("is refused by Remove everything when OVERHEAR_HOME is a symlink to it", async () => {
    fs.writeFileSync(path.join(fakeHome, "config.json"), "{}", { mode: 0o600 });
    const link = path.join(root, "link");
    fs.symlinkSync(fakeHome, link);
    vi.stubEnv("OVERHEAR_HOME", link);
    const out = await removeEverything();
    expect(out.removed).toEqual([]);
    expect(fs.existsSync(path.join(fakeHome, "config.json"))).toBe(true);
  });
});
