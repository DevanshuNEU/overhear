// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EVENT_CAP } from "./desk";
import { appendDeskEvent, callbacksDir, DeskStoreError, fileNameFor, isRowKey, loadDeskEvents } from "./store";

const KEY = "call_8f2a9c:booked_on_schedule:0";
let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "overhear-desk-"));
  vi.stubEnv("OVERHEAR_HOME", home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("row keys", () => {
  it("accepts a call id, a contract and an integer index, and names a plain file", () => {
    expect(isRowKey(KEY)).toBe(true);
    expect(fileNameFor(KEY)).toBe("call_8f2a9c.booked_on_schedule.0.json");
    expect(fileNameFor("c-1:promise_backed:12")).toBe("c-1.promise_backed.12.json");
  });

  it("refuses anything that could leave the folder or is not a key", () => {
    for (const bad of ["", "..", "../x:booked_on_schedule:0", "a/b:booked_on_schedule:0", "a\\b:booked_on_schedule:0", "a:booked_on_schedule:-1", "a:booked_on_schedule:1.5", "a:booked_on_schedule:", "a:other:0", ":booked_on_schedule:0", "a.b:booked_on_schedule:0", "a:booked_on_schedule:0\n", "a:booked_on_schedule:0/../x", `${"a".repeat(129)}:booked_on_schedule:0`, "a:booked_on_schedule:99999", "a%2F..:booked_on_schedule:0"]) {
      expect(isRowKey(bad), bad).toBe(false);
      expect(fileNameFor(bad), bad).toBeNull();
    }
    expect(isRowKey(7)).toBe(false);
  });
});

describe("desk file store", () => {
  it("has no events before anything is kept, and creates nothing when only reading", async () => {
    expect(await loadDeskEvents(KEY)).toEqual([]);
    expect(fs.existsSync(callbacksDir())).toBe(false);
  });

  it("keeps events in order in a 0600 file inside a 0700 folder, holding only the key and events", async () => {
    await appendDeskEvent(KEY, { type: "claimed", atMs: 1000 });
    const all = await appendDeskEvent(KEY, { type: "left_message", atMs: 2000 });
    expect(all).toEqual([
      { type: "claimed", atMs: 1000 },
      { type: "left_message", atMs: 2000 },
    ]);
    expect(await loadDeskEvents(KEY)).toEqual(all);
    const dir = callbacksDir();
    const file = path.join(dir, "call_8f2a9c.booked_on_schedule.0.json");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(Object.keys(JSON.parse(fs.readFileSync(file, "utf8"))).sort()).toEqual(["events", "key"]);
    expect(fs.readdirSync(dir)).toEqual(["call_8f2a9c.booked_on_schedule.0.json"]);
  });

  it("keeps rows in separate files", async () => {
    await appendDeskEvent(KEY, { type: "claimed", atMs: 1 });
    await appendDeskEvent("call_8f2a9c:booked_on_schedule:1", { type: "false_alarm", atMs: 2 });
    expect(await loadDeskEvents(KEY)).toHaveLength(1);
    expect(fs.readdirSync(callbacksDir())).toHaveLength(2);
  });

  it("does not lose events from appends that run together", async () => {
    await Promise.all(Array.from({ length: 10 }, (_, i) => appendDeskEvent(KEY, { type: "claimed", atMs: i + 1 })));
    expect(await loadDeskEvents(KEY)).toHaveLength(10);
  });

  it("refuses a bad key before touching the disk", async () => {
    await expect(appendDeskEvent("../../etc/passwd", { type: "claimed", atMs: 1 })).rejects.toMatchObject({ code: "bad_key" });
    await expect(loadDeskEvents("../x")).rejects.toBeInstanceOf(DeskStoreError);
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it("refuses a write past the cap and leaves the file as it was", async () => {
    for (let i = 0; i < EVENT_CAP; i++) await appendDeskEvent(KEY, { type: "claimed", atMs: i + 1 });
    await expect(appendDeskEvent(KEY, { type: "claimed", atMs: 999 })).rejects.toMatchObject({ code: "too_many" });
    expect(await loadDeskEvents(KEY)).toHaveLength(EVENT_CAP);
  });

  it("treats a corrupt file as empty and replaces it on the next write", async () => {
    await appendDeskEvent(KEY, { type: "claimed", atMs: 1 });
    const file = path.join(callbacksDir(), "call_8f2a9c.booked_on_schedule.0.json");
    for (const junk of ["not json", "[]", JSON.stringify({ key: "other:booked_on_schedule:0", events: [{ type: "claimed", atMs: 1 }] }), JSON.stringify({ key: KEY, events: "x" })]) {
      fs.writeFileSync(file, junk, { mode: 0o600 });
      expect(await loadDeskEvents(KEY)).toEqual([]);
    }
    expect(await appendDeskEvent(KEY, { type: "claimed", atMs: 5 })).toEqual([{ type: "claimed", atMs: 5 }]);
  });

  it("drops stored events of an unknown type when reading", async () => {
    await appendDeskEvent(KEY, { type: "claimed", atMs: 1 });
    const file = path.join(callbacksDir(), "call_8f2a9c.booked_on_schedule.0.json");
    fs.writeFileSync(file, JSON.stringify({ key: KEY, events: [{ type: "old_kind", atMs: 1 }, { type: "claimed", atMs: 2 }] }), { mode: 0o600 });
    expect(await loadDeskEvents(KEY)).toEqual([{ type: "claimed", atMs: 2 }]);
  });

  it("refuses a file that is not 0600 and a file that is a symlink", async () => {
    await appendDeskEvent(KEY, { type: "claimed", atMs: 1 });
    const file = path.join(callbacksDir(), "call_8f2a9c.booked_on_schedule.0.json");
    fs.chmodSync(file, 0o644);
    await expect(loadDeskEvents(KEY)).rejects.toThrow(/0600/);
    fs.rmSync(file);
    fs.writeFileSync(path.join(home, "elsewhere.json"), "{}");
    fs.symlinkSync(path.join(home, "elsewhere.json"), file);
    await expect(loadDeskEvents(KEY)).rejects.toThrow(/symlink/);
  });

  it("refuses a folder that is open to other users", async () => {
    await appendDeskEvent(KEY, { type: "claimed", atMs: 1 });
    fs.chmodSync(callbacksDir(), 0o755);
    await expect(appendDeskEvent(KEY, { type: "claimed", atMs: 2 })).rejects.toThrow(/open to other users/);
  });

  it("refuses to write inside a git repository", async () => {
    fs.mkdirSync(path.join(home, ".git"));
    await expect(appendDeskEvent(KEY, { type: "claimed", atMs: 1 })).rejects.toMatchObject({ code: "in_repo" });
    expect(fs.existsSync(callbacksDir())).toBe(false);
  });
});
