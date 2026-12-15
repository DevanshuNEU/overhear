// @vitest-environment node
// A key save that is in flight when "Remove everything" runs must not land after it, and a save that starts during one is refused.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const gate = vi.hoisted(() => ({ release: undefined as undefined | (() => void), wait: () => Promise.resolve() }));
const hold = () => {
  const p = new Promise<void>((resolve) => (gate.release = resolve));
  gate.wait = () => p;
};

vi.mock("@/pull/retell-source", async (original) => ({ ...(await original<object>()), checkKey: async () => (await gate.wait(), "ok") }));
vi.mock("@/schedule/opendental/check-keys", async (original) => ({ ...(await original<object>()), checkOpenDentalKeys: async () => (await gate.wait(), "ok") }));

import { startRemoval, finishRemoval } from "./removal-epoch";
import { removeEverything, tuneRemovalWaitForTests } from "./forget-all";
import { serializeKeyWrite } from "./key-writes";
import { POST as connectPost } from "@/app/api/connect/route";
import { POST as keysPost } from "@/app/api/schedule-keys/route";
import { POST as pullsPost } from "@/app/api/pulls/route";

const HOST = "localhost:3000";
let root: string;
let home: string;

const req = (url: string, body: unknown) =>
  new Request(url, { method: "POST", headers: { host: HOST, origin: `http://${HOST}`, "content-type": "application/json" }, body: JSON.stringify(body) });
const saveRetell = () => connectPost(req("http://localhost:3000/api/connect", { key: "key_ABCDEF0123456789" }));
const saveOd = () => keysPost(req("http://localhost:3000/api/schedule-keys", { developerKey: "devKEY0123456789", customerKey: "custKEY0123456789" }));
const nap = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  gate.wait = () => Promise.resolve();
  tuneRemovalWaitForTests(200);
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "overhear-keywrites-")));
  home = path.join(root, "home");
  fs.mkdirSync(home, { mode: 0o700 });
  vi.stubEnv("OVERHEAR_HOME", home);
  vi.stubEnv("OVERHEAR_LOCAL", "1");
  vi.stubEnv("__NEXT_PRIVATE_ORIGIN", "http://127.0.0.1:3000");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  gate.release?.();
  tuneRemovalWaitForTests();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("a Retell key save in flight", () => {
  it("lands nothing after Remove everything, and the save answers that it was removed", async () => {
    hold();
    const saving = saveRetell();
    await nap(10);
    await removeEverything();
    gate.release?.();
    const res = await saving;
    expect(res.status).toBe(409);
    expect(fs.existsSync(path.join(home, "config.json"))).toBe(false);
  });

  it("is refused outright while a removal runs", async () => {
    startRemoval();
    try {
      const res = await saveRetell();
      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe("removing");
    } finally {
      finishRemoval();
    }
    expect(fs.existsSync(path.join(home, "config.json"))).toBe(false);
  });
});

describe("an Open Dental keys save in flight", () => {
  it("lands nothing after Remove everything", async () => {
    hold();
    const saving = saveOd();
    await nap(10);
    await removeEverything();
    gate.release?.();
    const res = await saving;
    expect(res.status).toBe(409);
    expect(fs.existsSync(path.join(home, "opendental.json"))).toBe(false);
  });

  it("is refused outright while a removal runs", async () => {
    startRemoval();
    try {
      expect((await saveOd()).status).toBe(409);
    } finally {
      finishRemoval();
    }
  });
});

describe("Remove everything waits for a key write that is running", () => {
  it("waits for a write that finishes in time", async () => {
    let done = false;
    void serializeKeyWrite(async () => {
      await nap(40);
      done = true;
    });
    await removeEverything();
    expect(done).toBe(true);
  });

  it("reports both key groups as failed when the write does not finish in time", async () => {
    fs.writeFileSync(path.join(home, "config.json"), "{}", { mode: 0o600 });
    fs.writeFileSync(path.join(home, "opendental.json"), "{}", { mode: 0o600 });
    void serializeKeyWrite(() => new Promise<void>(() => undefined));
    const out = await removeEverything();
    expect(out.failed).toEqual(expect.arrayContaining(["retell_key", "open_dental_keys"]));
    expect(out.removed).not.toContain("retell_key");
  });
  // Last in the file: it leaves a write that never ends at the head of the shared queue.
});

describe("POST /api/pulls", () => {
  it("refuses while a removal runs", async () => {
    startRemoval();
    try {
      const res = await pullsPost(req("http://localhost:3000/api/pulls", {}));
      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe("removing");
    } finally {
      finishRemoval();
    }
  });
});
