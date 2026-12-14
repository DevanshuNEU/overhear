// @vitest-environment node
// The call-back list's local recheck route: after the front desk marks a row Rebooked, read the clinic's Open Dental schedule
// with the saved keys and say whether the new visit is there.
import { readFileSync } from "node:fs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkSample } from "@/demo-samples";
import { appointmentRow, createFakeOpenDental, type FakeOpenDental } from "@/schedule/opendental/fake";
import { readOpenDentalKeys, readOpenDentalKeysStamp, writeOpenDentalKeys } from "@/schedule/opendental/keys";
import { nextStored, saveProviders } from "@/schedule/providers-store";
import type { CallReport } from "@/report/schema";

const held = new Map<string, unknown>();
vi.mock("@/pull/pull", async (original) => ({
  ...(await original<object>()),
  getOutcome: (callId: string) => (held.has(callId) ? { meta: {}, outcome: held.get(callId) } : null),
}));

import { keptLocalRecheck, localRecheckState, recheckLocal, resetLocalRechecks, tuneLocalReaderForTests } from "@/callbacks/local-recheck";
import { DELETE as disconnect } from "../schedule-keys/route";
import { POST } from "./[id]/recheck/route";

const NEVER: CallReport = checkSample(JSON.parse(readFileSync("eval/engine/cases/schedule-missing-never-created.json", "utf8"))).report;
const KEY = `${NEVER.callId}:booked_on_schedule:0`;
const HOST = "localhost:3000";
const ORIGIN = `http://${HOST}`;
const NOW = Date.UTC(2027, 1, 18, 22, 0, 0);
const CLICK = NOW - 60_000;
/** When the case's call ended. */
const CALL_END = 1802973600000 + 90_000;
const PATIENT = 1042;
/** The call's own booking record. */
const OWN_BOOKING = 9187;

const stamp = (ms: number) => new Date(ms - 8 * 3_600_000).toISOString().slice(0, 19).replace("T", " ") + " -08:00";
const visit = (aptNum: number, over: Record<string, unknown> = {}) =>
  appointmentRow(aptNum, { PatNum: PATIENT, AptDateTime: "2027-02-22 09:00:00 -08:00", ProvNum: 2, SecDateTEntry: stamp(CALL_END + 30_000), DateTStamp: stamp(CALL_END + 30_000), ...over });

let home: string;
let od: FakeOpenDental;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "overhear-recheck-"));
  vi.stubEnv("OVERHEAR_HOME", home);
  vi.stubEnv("OVERHEAR_LOCAL", "1");
  vi.stubEnv("__NEXT_PRIVATE_ORIGIN", "http://127.0.0.1:3000");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  held.clear();
  held.set(NEVER.callId, { kind: "report", report: NEVER });
  resetLocalRechecks();
  tuneLocalReaderForTests({ minGapMs: 0, maxAttempts: 1, backoffBaseMs: 0, sleep: async () => undefined });
  od = createFakeOpenDental({ now: () => NOW });
  vi.stubGlobal("fetch", od.fetch);
});
afterEach(() => {
  tuneLocalReaderForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

const saveKeys = () => writeOpenDentalKeys({ developerKey: "dev-key-for-test", customerKey: "cust-key-for-test" });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const post = (body: unknown, id = KEY, headers: Record<string, string> = {}) =>
  POST(
    new Request(`http://${HOST}/api/callbacks/${encodeURIComponent(id)}/recheck`, {
      method: "POST",
      headers: { host: HOST, origin: ORIGIN, "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    ctx(id),
  );

describe("POST /api/callbacks/[id]/recheck: the guards", () => {
  it("answers 404 on a hosted copy, before anything else", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "");
    expect((await post({ rebookedAtMs: CLICK })).status).toBe(404);
    expect(od.requests).toHaveLength(0);
  });

  it("refuses a foreign Origin and a foreign Host", async () => {
    await saveKeys();
    expect((await post({ rebookedAtMs: CLICK }, KEY, { origin: "http://evil.example" })).status).toBe(403);
    expect((await post({ rebookedAtMs: CLICK }, KEY, { host: "evil.example", origin: "http://evil.example" })).status).toBe(403);
    expect(od.requests).toHaveLength(0);
  });

  it("refuses a bad id with a 400", async () => {
    for (const id of ["nope", "call_x:other:0", "../etc:booked_on_schedule:0", `${KEY}x`, `${NEVER.callId}:booked_on_schedule:10000`, `${NEVER.callId}:booked_on_schedule:01`]) {
      const res = await post({ rebookedAtMs: CLICK }, id);
      expect(res.status, id).toBe(400);
    }
    expect(od.requests).toHaveLength(0);
  });

  it("refuses a body over 512 bytes, whether it says so or not", async () => {
    const big = JSON.stringify({ rebookedAtMs: CLICK, pad: "x".repeat(600) });
    expect((await post(big)).status).toBe(413);
    const streamed = new Request(`http://${HOST}/api/callbacks/${encodeURIComponent(KEY)}/recheck`, {
      method: "POST",
      headers: { host: HOST, origin: ORIGIN, "content-type": "application/json" },
      body: new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(big));
          c.close();
        },
      }),
      // @ts-expect-error Node needs this for a streamed body.
      duplex: "half",
    });
    expect((await POST(streamed, ctx(KEY))).status).toBe(413);
  });

  it("refuses a body that is not JSON, not an object, or not sent as JSON", async () => {
    expect((await post("nope")).status).toBe(400);
    expect((await post("[1]")).status).toBe(400);
    expect((await post("")).status).toBe(400);
    expect((await post({ rebookedAtMs: CLICK }, KEY, { "content-type": "text/plain" })).status).toBe(415);
  });

  it("refuses a Rebooked time nobody can believe", async () => {
    for (const rebookedAtMs of [NOW - 2 * 86_400_000, NOW + 3_600_000, 0, -5, 1.5, "now", null]) {
      expect((await post({ rebookedAtMs })).status, String(rebookedAtMs)).toBe(400);
    }
    expect((await post({})).status).toBe(400);
    expect(od.requests).toHaveLength(0);
  });
});

describe("POST /api/callbacks/[id]/recheck: the answers", () => {
  it("says cant_check when the pull store does not hold the call, with no read", async () => {
    await saveKeys();
    held.clear();
    const res = await post({ rebookedAtMs: CLICK });
    expect(await res.json()).toEqual({ status: "cant_check" });
    expect(od.requests).toHaveLength(0);
  });

  it("says cant_check when the pull holds the call but not as a report", async () => {
    await saveKeys();
    held.set(NEVER.callId, { kind: "pending" });
    expect(await (await post({ rebookedAtMs: CLICK })).json()).toEqual({ status: "cant_check" });
  });

  it("says not_connected, not cant_check, when no keys are saved, and reads nothing", async () => {
    const res = await post({ rebookedAtMs: CLICK });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "not_connected" });
    expect(od.requests).toHaveLength(0);
  });

  it("says cant_check when the report has no schedule policy", async () => {
    await saveKeys();
    const bare = structuredClone(NEVER);
    delete bare.policy.schedule;
    held.set(NEVER.callId, { kind: "report", report: bare });
    expect(await (await post({ rebookedAtMs: CLICK })).json()).toEqual({ status: "cant_check" });
    expect(od.requests).toHaveLength(0);
  });

  it("finds the new visit with the saved keys and answers its start, with no doctor name", async () => {
    await saveKeys();
    od.upsert(visit(5001));
    const res = await post({ rebookedAtMs: CLICK });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(await res.json()).toEqual({ status: "found", startLocal: "2027-02-22 09:00:00" });
    expect(od.requests.every((r) => r.method === "GET")).toBe(true);
    // Only this patient's rows are asked for, with the saved keys.
    expect(od.requests.some((r) => r.url.includes(`PatNum=${PATIENT}`))).toBe(true);
    expect(od.requests[0].authorization).toBe("ODFHIR dev-key-for-test/cust-key-for-test");
  });

  it("names the doctor when the tick stored a list that has the visit's provider, and not an id for one it does not", async () => {
    await saveKeys();
    od.upsert(visit(5001));
    const stamp = await readOpenDentalKeysStamp();
    expect(stamp).not.toBeNull();
    await saveProviders(nextStored(null, { v: 1, status: "read", list: [{ id: "2", names: ["Dr. Osei", "Amara Osei"] }] }, NOW - 120_000, stamp));
    expect(await (await post({ rebookedAtMs: CLICK })).json()).toEqual({ status: "found", startLocal: "2027-02-22 09:00:00", provider: "Dr. Osei" });
    // A list that lacks the provider, or a failed refresh after a good list: no name for the first, the good list for the second.
    resetLocalRechecks();
    await saveProviders(nextStored(null, { v: 1, status: "read", list: [{ id: "9", names: ["Dr. Other"] }] }, NOW - 120_000, stamp));
    expect(await (await post({ rebookedAtMs: CLICK })).json()).toEqual({ status: "found", startLocal: "2027-02-22 09:00:00" });
    resetLocalRechecks();
    const good = nextStored(null, { v: 1, status: "read", list: [{ id: "2", names: ["Dr. Osei"] }] }, NOW - 120_000, stamp);
    await saveProviders(nextStored(good, { v: 1, status: "could_not_read", reason: "network" }, NOW - 60_000, stamp));
    expect(await (await post({ rebookedAtMs: CLICK })).json()).toMatchObject({ provider: "Dr. Osei" });
  });

  it("does not name a doctor from a list kept under other keys", async () => {
    await saveKeys();
    od.upsert(visit(5001));
    await saveProviders(nextStored(null, { v: 1, status: "read", list: [{ id: "2", names: ["Dr. Osei"] }] }, NOW - 120_000, "some-other-keys"));
    expect(await (await post({ rebookedAtMs: CLICK })).json()).toEqual({ status: "found", startLocal: "2027-02-22 09:00:00" });
  });

  it("is missing when the schedule holds no new visit", async () => {
    await saveKeys();
    expect(await (await post({ rebookedAtMs: CLICK })).json()).toEqual({ status: "missing" });
  });

  it("never returns another patient's visit, id or note", async () => {
    await saveKeys();
    od.upsert(visit(777, { PatNum: 88123, AptDateTime: "2027-02-19 08:00:00 -08:00", Note: "someone-else" }));
    od.upsert(visit(5002, { AptDateTime: "2027-03-01 10:30:00 -08:00" }));
    const text = JSON.stringify(await (await post({ rebookedAtMs: CLICK })).json());
    expect(text).toBe(JSON.stringify({ status: "found", startLocal: "2027-03-01 10:30:00" }));
    for (const secret of ["88123", "777", "someone-else", "5002", String(PATIENT)]) expect(text).not.toContain(secret);
  });

  it("is missing when the only visits are another patient's, a visit booked before the call ended", async () => {
    await saveKeys();
    od.upsert(visit(777, { PatNum: 88123 }));
    od.upsert(visit(5003, { SecDateTEntry: stamp(CALL_END - 10 * 60_000), DateTStamp: stamp(CALL_END - 10 * 60_000) }));
    expect(await (await post({ rebookedAtMs: CLICK })).json()).toEqual({ status: "missing" });
  });

  it("leaves out the call's own booking", async () => {
    await saveKeys();
    od.upsert(visit(OWN_BOOKING));
    expect(await (await post({ rebookedAtMs: CLICK })).json()).toEqual({ status: "missing" });
  });

  it("says read_failed, never missing, when Open Dental cannot be reached", async () => {
    await saveKeys();
    od.setOfficeOffline(true);
    expect(await (await post({ rebookedAtMs: CLICK })).json()).toEqual({ status: "read_failed" });
  });

  it("reads at most once per row every 30 seconds", async () => {
    await saveKeys();
    expect(await (await post({ rebookedAtMs: CLICK })).json()).toEqual({ status: "missing" });
    const reads = od.requests.length;
    od.upsert(visit(5004));
    expect(await (await post({ rebookedAtMs: CLICK })).json()).toEqual({ status: "missing" });
    expect(od.requests).toHaveLength(reads);
    vi.setSystemTime(NOW + 31_000);
    expect(await (await post({ rebookedAtMs: CLICK + 31_000 })).json()).toMatchObject({ status: "found" });
  });

  it("answers a kept answer without reading the keys file, and not_connected once the keys are forgotten", async () => {
    await saveKeys();
    od.upsert(visit(5001));
    expect(await (await post({ rebookedAtMs: CLICK })).json()).toMatchObject({ status: "found" });
    // A kept answer is served even when the keys file cannot be read.
    const keysPath = path.join(home, "opendental.json");
    fs.chmodSync(keysPath, 0o000);
    try {
      expect(await (await post({ rebookedAtMs: CLICK })).json()).toMatchObject({ status: "found" });
    } finally {
      fs.chmodSync(keysPath, 0o600);
    }
    const gone = await disconnect(new Request(`http://${HOST}/api/schedule-keys`, { method: "DELETE", headers: { host: HOST, origin: ORIGIN } }));
    expect(gone.status).toBe(200);
    expect(await (await post({ rebookedAtMs: CLICK })).json()).toEqual({ status: "not_connected" });
  });

  it("a look that began before a reset writes into the discarded cache, not the new one", async () => {
    await saveKeys();
    od.upsert(visit(5001));
    const cache = localRecheckState();
    const keys = await readOpenDentalKeys();
    resetLocalRechecks();
    expect(await recheckLocal(NEVER.callId, KEY, keys, Date.now, cache)).toMatchObject({ status: "found" });
    expect(keptLocalRecheck(NEVER.callId, KEY)).toBeUndefined();
  });

  it("never puts a key in an answer", async () => {
    await saveKeys();
    for (const res of [await post({ rebookedAtMs: CLICK }), await post({ rebookedAtMs: CLICK, extra: 1 }, "bad")]) {
      expect(await res.text()).not.toMatch(/dev-key-for-test|cust-key-for-test/);
    }
  });
});
