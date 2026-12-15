// @vitest-environment node
// A save that was admitted before the removal began and never finishes: the removal still takes what it can, but does not report the
// group that save writes to as removed. The waits are mocked to hang, so no real save has to.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hang = vi.hoisted(() => ({ pin: false, desk: false, check: false }));
const never = () => new Promise<void>(() => undefined);

vi.mock("@/pinned/store", async (original) => ({ ...(await original<object>()), whenPinSavesIdle: () => (hang.pin ? never() : Promise.resolve()) }));
vi.mock("@/callbacks/store", async (original) => ({ ...(await original<object>()), whenDeskWritesIdle: () => (hang.desk ? never() : Promise.resolve()) }));
vi.mock("@/schedule/store", async (original) => ({ ...(await original<object>()), whenCheckSavesIdle: () => (hang.check ? never() : Promise.resolve()) }));

import { removeEverything, tuneRemovalWaitForTests } from "./forget-all";
import { resetTickForTests, scheduleTick } from "@/local-schedule/tick";
import { writeKey } from "@/pull/key-store";

let root: string;
let home: string;

const write = (rel: string) => {
  const file = path.join(home, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, "{}", { mode: 0o600 });
};

beforeEach(async () => {
  hang.pin = hang.desk = hang.check = false;
  tuneRemovalWaitForTests(40);
  resetTickForTests();
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "overhear-stuck-")));
  home = path.join(root, "home");
  fs.mkdirSync(home, { mode: 0o700 });
  vi.stubEnv("OVERHEAR_HOME", home);
  await writeKey("retell-key-value");
  write("checks/call_a-1.json");
  write("callbacks/call_a.booked_on_schedule.0.json");
  write("pinned/pin-abc.json");
});
afterEach(() => {
  tuneRemovalWaitForTests();
  resetTickForTests();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("a save that never finishes", () => {
  it("makes the kept tests fail, not succeed, while the other groups are removed", async () => {
    hang.pin = true;
    const out = await removeEverything();
    expect(out.failed).toEqual(["kept_tests"]);
    expect(out.removed.sort()).toEqual(["call_backs", "checks", "retell_key"]);
    expect(fs.existsSync(path.join(home, "pinned"))).toBe(false);
  });

  it("makes the call-back marks fail", async () => {
    hang.desk = true;
    const out = await removeEverything();
    expect(out.failed).toEqual(["call_backs"]);
    expect(out.removed.sort()).toEqual(["checks", "kept_tests", "retell_key"]);
  });

  it("makes the schedule checks fail when a check save hangs", async () => {
    hang.check = true;
    const out = await removeEverything();
    expect(out.failed).toEqual(["checks"]);
    expect(out.removed).not.toContain("checks");
  });

  it("makes the schedule checks fail when a tick never ends, and still removes the rest", async () => {
    void scheduleTick({ keys: () => never() as never, now: () => 1_000 });
    await new Promise((r) => setImmediate(r));
    const out = await removeEverything();
    expect(out.failed).toEqual(["checks"]);
    expect(out.removed.sort()).toEqual(["call_backs", "kept_tests", "retell_key"]);
  });

  it("reports nothing as failed when every wait ends in time", async () => {
    const out = await removeEverything();
    expect(out.failed).toEqual([]);
    expect(out.removed.sort()).toEqual(["call_backs", "checks", "kept_tests", "retell_key"]);
  });
});
