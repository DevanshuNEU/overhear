// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OpenDentalKeysError, openDentalKeysPath, readOpenDentalKeys, readOpenDentalKeysStatus, forgetOpenDentalKeys, writeOpenDentalKeys } from "./keys";

let home: string;
let env: Record<string, string | undefined>;
const KEYS = { developerKey: "devKEY123abc", customerKey: "custKEY456def" };

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "overhear-od-keys-"));
  fs.chmodSync(home, 0o700);
  env = { OVERHEAR_HOME: home };
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe("opendental keys", () => {
  it("writes opendental.json at mode 0600 and reads it back", async () => {
    await writeOpenDentalKeys(KEYS, env);
    const file = openDentalKeysPath(env);
    expect(file).toBe(path.join(home, "opendental.json"));
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(await readOpenDentalKeys(env)).toEqual(KEYS);
  });

  it("leaves no temp file behind", async () => {
    await writeOpenDentalKeys(KEYS, env);
    expect(fs.readdirSync(home)).toEqual(["opendental.json"]);
  });

  it("creates a missing home folder at 0700", async () => {
    const nested = path.join(home, "fresh");
    await writeOpenDentalKeys(KEYS, { OVERHEAR_HOME: nested });
    expect(fs.statSync(nested).mode & 0o777).toBe(0o700);
  });

  it("says what to do when the file is missing", async () => {
    const err = await readOpenDentalKeys(env).catch((e) => e);
    expect(err).toBeInstanceOf(OpenDentalKeysError);
    expect(err).toMatchObject({ code: "keys_missing" });
    expect(err.fix).toMatch(/opendental\.json/);
    expect(err.message.length).toBeGreaterThan(0);
  });

  it("refuses a file that is not 0600, without printing the keys", async () => {
    await writeOpenDentalKeys(KEYS, env);
    fs.chmodSync(openDentalKeysPath(env), 0o644);
    const err = await readOpenDentalKeys(env).catch((e) => e);
    expect(err).toMatchObject({ code: "keys_unsafe" });
    expect(JSON.stringify([err.message, err.fix])).not.toContain(KEYS.developerKey);
    expect(err.fix).toMatch(/chmod 600/);
  });

  it("refuses a file that is not valid, without printing its text", async () => {
    await writeOpenDentalKeys(KEYS, env);
    const file = openDentalKeysPath(env);
    fs.writeFileSync(file, '{"developerKey":"secretvalue-1","customerKey":""}', { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    const err = await readOpenDentalKeys(env).catch((e) => e);
    expect(err).toMatchObject({ code: "keys_invalid" });
    expect(JSON.stringify([err.message, err.fix])).not.toContain("secretvalue-1");
  });

  it("refuses text that is not JSON", async () => {
    await writeOpenDentalKeys(KEYS, env);
    const file = openDentalKeysPath(env);
    fs.writeFileSync(file, "not json secretvalue-2");
    fs.chmodSync(file, 0o600);
    const err = await readOpenDentalKeys(env).catch((e) => e);
    expect(err).toMatchObject({ code: "keys_invalid" });
    expect(JSON.stringify([err.message, err.fix])).not.toContain("secretvalue-2");
  });

  it.each([
    ["empty", { developerKey: "", customerKey: "x" }],
    ["with a space", { developerKey: "a b", customerKey: "x" }],
    ["with a slash", { developerKey: "a/b", customerKey: "x" }],
    ["too long", { developerKey: "a".repeat(300), customerKey: "x" }],
  ])("will not write a key that is %s", async (_n, keys) => {
    await expect(writeOpenDentalKeys(keys, env)).rejects.toMatchObject({ code: "keys_invalid" });
    expect(fs.existsSync(openDentalKeysPath(env))).toBe(false);
  });
});

describe("opendental keys status and removal", () => {
  it("reports stored with the check time, and a plain read still returns only the two keys", async () => {
    expect(await readOpenDentalKeysStatus(env)).toEqual({ stored: false, checkedAtMs: null });
    await writeOpenDentalKeys(KEYS, env, { checkedAtMs: 1_800_000_000_000 });
    expect(await readOpenDentalKeysStatus(env)).toEqual({ stored: true, checkedAtMs: 1_800_000_000_000 });
    expect(await readOpenDentalKeys(env)).toEqual(KEYS);
    await writeOpenDentalKeys(KEYS, env);
    expect(await readOpenDentalKeysStatus(env)).toEqual({ stored: true, checkedAtMs: null });
  });

  it("refuses to report on a file other users can read", async () => {
    await writeOpenDentalKeys(KEYS, env);
    fs.chmodSync(openDentalKeysPath(env), 0o644);
    await expect(readOpenDentalKeysStatus(env)).rejects.toMatchObject({ code: "keys_unsafe" });
  });

  it("removes the file, and is fine when there is none or no folder", async () => {
    await writeOpenDentalKeys(KEYS, env);
    await forgetOpenDentalKeys(env);
    expect(fs.existsSync(openDentalKeysPath(env))).toBe(false);
    await forgetOpenDentalKeys(env);
    await forgetOpenDentalKeys({ OVERHEAR_HOME: path.join(home, "missing") });
  });

  it("will not delete through a symlinked folder", async () => {
    await writeOpenDentalKeys(KEYS, env);
    const link = path.join(os.tmpdir(), `overhear-od-link-${process.pid}`);
    fs.symlinkSync(home, link);
    try {
      await expect(forgetOpenDentalKeys({ OVERHEAR_HOME: link })).rejects.toBeInstanceOf(OpenDentalKeysError);
      expect(fs.existsSync(openDentalKeysPath(env))).toBe(true);
    } finally {
      fs.unlinkSync(link);
    }
  });
});

describe("opendental keys in a git repository", () => {
  it("refuses to write inside a repo, before and after resolving a symlink, and writes nothing", async () => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "overhear-od-repo-")));
    const link = path.join(os.tmpdir(), `overhear-od-repolink-${process.pid}`);
    try {
      fs.mkdirSync(path.join(repo, ".git"));
      const inside = path.join(repo, "home");
      await expect(writeOpenDentalKeys(KEYS, { OVERHEAR_HOME: inside })).rejects.toMatchObject({ code: "keys_unsafe", message: expect.stringContaining("git repository") });
      expect(fs.existsSync(inside)).toBe(false);
      fs.symlinkSync(repo, link);
      await expect(writeOpenDentalKeys(KEYS, { OVERHEAR_HOME: path.join(link, "home") })).rejects.toMatchObject({ code: "keys_unsafe" });
      expect(fs.readdirSync(repo)).toEqual([".git"]);
    } finally {
      fs.rmSync(link, { force: true });
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
