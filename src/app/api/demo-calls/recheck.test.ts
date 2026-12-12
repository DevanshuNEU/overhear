// @vitest-environment node
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkSample } from "@/demo-samples";
import type { CallReport } from "@/report/schema";
import type { FoundRead, ScheduleRead } from "@/schedule/types";

const NEVER: CallReport = checkSample(JSON.parse(readFileSync("eval/engine/cases/schedule-missing-never-created.json", "utf8"))).report;

const mocks = vi.hoisted(() => ({
  listRange: vi.fn(),
  cached: vi.fn(),
  backend: { value: "opendental" as "opendental" | "local" },
}));
vi.mock("@/lib/env", () => ({ env: { RETELL_API_KEY: "key_test_secret", RETELL_AGENT_ID: "agent_demo" }, clinicBackendSettings: () => ({ backend: mocks.backend.value, dailyCap: 20 }) }));
vi.mock("@/clinic/od-keys", () => ({ resolveOdKeys: async () => ({ developerKey: "dev", customerKey: "cust" }) }));
vi.mock("@/schedule/opendental/client", () => ({ createOpenDentalReader: () => ({ source: "opendental", readById: vi.fn(), listDay: vi.fn(), listRange: mocks.listRange }) }));
vi.mock("@/demo-call/store", () => ({ cachedDemoReport: mocks.cached }));
vi.mock("@/db/client", () => ({ db: {} }));
vi.mock("@/demo-call/schedule", () => ({ callEndMs: (ev: { callStartMs: number; callFields: { duration_ms: number } }) => ev.callStartMs + ev.callFields.duration_ms, demoClinicProviders: async () => ({ v: 1, status: "read", list: [{ id: "2", names: ["Dr. Nair"] }] }) }));

import { POST } from "./[callId]/recheck/route";
import { DEMO_COOKIE, signDemoCookie } from "@/demo-call/cookie";
import { resetRechecks } from "@/demo-call/recheck";
import { DEMO_CALL_MESSAGE } from "@/demo-call/words";

const CALL = NEVER.callId;
const KEY = `${CALL}:booked_on_schedule:0`;
const cookieFor = (...ids: string[]) => `${DEMO_COOKIE}=${signDemoCookie(ids, "key_test_secret")}`;
let n = 0;
const ip = () => `10.8.${Math.floor(++n / 200)}.${n % 200}`;

type Init = { id?: string; body?: unknown; raw?: string; cookie?: string | null; origin?: string; host?: string; ip?: string };
const post = (init: Init = {}) => {
  const id = init.id ?? CALL;
  const body = init.raw ?? JSON.stringify(init.body ?? { key: KEY, rebookedAtMs: Date.now() - 60_000 });
  return POST(
    new Request(`https://demo.example/api/demo-calls/${id}/recheck`, {
      method: "POST",
      body,
      headers: {
        "x-real-ip": init.ip ?? ip(),
        ...(init.cookie === null ? {} : { cookie: init.cookie ?? cookieFor(CALL) }),
        ...(init.origin ? { origin: init.origin } : {}),
        ...(init.host ? { host: init.host } : {}),
      },
    }),
    { params: Promise.resolve({ callId: id }) },
  );
};

const mine = (over: Partial<FoundRead> = {}): FoundRead => ({
  source: "opendental", outcome: "found", recordId: "601", patientRef: "1042", status: "Scheduled", active: true,
  startLocal: "2027-02-22 09:00:00", startOffsetMinutes: -480, createdAt: Date.now(), createdOffsetMinutes: -480,
  changedAt: Date.now(), changedOffsetMinutes: -480, note: "overhear-demo:abc", op: 1, provNum: 2, lengthMinutes: 30, serverTimeMs: Date.now(), readAtMs: Date.now(), ...over,
});
const listed = (...reads: ScheduleRead[]) => ({ outcome: "listed", reads, readAtMs: Date.now() });

beforeEach(() => {
  vi.stubEnv("OVERHEAR_LOCAL", "");
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2027, 1, 18, 22, 0, 0) });
  mocks.backend.value = "opendental";
  mocks.cached.mockReset().mockReturnValue(NEVER);
  mocks.listRange.mockReset().mockResolvedValue(listed());
  resetRechecks();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("POST /api/demo-calls/[callId]/recheck", () => {
  it("answers found with the visit's start and doctor and nothing else", async () => {
    mocks.listRange.mockResolvedValue(listed(mine()));
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ status: "found", startLocal: "2027-02-22 09:00:00", provider: "Dr. Nair" });
  });

  it("answers missing when the schedule holds no new visit for the patient", async () => {
    mocks.listRange.mockResolvedValue(listed(mine({ createdAt: 1802973690000 - 10 * 60_000 })));
    expect(await (await post()).json()).toEqual({ status: "missing" });
  });

  it("never carries another patient's data, however soon their visit", async () => {
    mocks.listRange.mockResolvedValue(listed(mine({ patientRef: "90210", recordId: "999", startLocal: "2027-02-19 08:00:00", note: "overhear-demo:other" }), mine()));
    const text = JSON.stringify(await (await post()).json());
    expect(text).toContain("2027-02-22 09:00:00");
    for (const secret of ["90210", "999", "other", "1042", "601", "overhear-demo"]) expect(text).not.toContain(secret);
  });

  it("answers read_failed, with a 200, when the schedule could not be read", async () => {
    mocks.listRange.mockResolvedValue({ outcome: "could_not_read", reason: "timeout", error: { code: "timeout", message: "x", fix: "y" }, readAtMs: 1 });
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "read_failed" });
  });

  it("answers cant_check when the patient cannot be told, and reads nothing", async () => {
    const unknown = structuredClone(NEVER);
    for (const tool of Object.values(unknown.policy.tools)) delete tool.recordPatient;
    mocks.cached.mockReturnValue(unknown);
    expect(await (await post()).json()).toEqual({ status: "cant_check" });
    expect(mocks.listRange).not.toHaveBeenCalled();
  });

  it("answers 404 without a cookie, with a forged one, and for a call that is not this visitor's", async () => {
    for (const cookie of [null, `${DEMO_COOKIE}=1.${CALL}.${"0".repeat(64)}`, cookieFor("call_someone_else")]) {
      const res = await post({ cookie });
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ error: "not_found", message: DEMO_CALL_MESSAGE.not_found });
    }
    expect(mocks.listRange).not.toHaveBeenCalled();
  });

  it("answers 404 for an id that is not a Retell call id, even with a cookie that names it", async () => {
    expect((await post({ id: "..%2Fx", cookie: cookieFor("..%2Fx") })).status).toBe(404);
  });

  it("answers 403 to a request from another site", async () => {
    expect((await post({ origin: "https://evil.example", host: "demo.example" })).status).toBe(403);
    expect(mocks.listRange).not.toHaveBeenCalled();
  });

  it("answers 404 on a local copy", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "1");
    expect((await post()).status).toBe(404);
  });

  it.each([
    ["an empty body", ""],
    ["not JSON", "{nope"],
    ["an array", "[]"],
    ["no key", JSON.stringify({ rebookedAtMs: Date.now() })],
    ["another call's key", JSON.stringify({ key: "call_other:booked_on_schedule:0", rebookedAtMs: Date.now() })],
    ["a key that is not a row", JSON.stringify({ key: "../../etc", rebookedAtMs: Date.now() })],
    ["no time", JSON.stringify({ key: KEY })],
    ["a time as text", JSON.stringify({ key: KEY, rebookedAtMs: "now" })],
    ["a time a week old", JSON.stringify({ key: KEY, rebookedAtMs: Date.now() - 7 * 86_400_000 })],
    ["a time in the future", JSON.stringify({ key: KEY, rebookedAtMs: Date.now() + 3_600_000 })],
    ["a body that is too large", JSON.stringify({ key: KEY, rebookedAtMs: Date.now(), pad: "x".repeat(600) })],
  ])("answers 400 for %s", async (_name, raw) => {
    const res = await post({ raw });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "bad_request" });
    expect(mocks.listRange).not.toHaveBeenCalled();
  });

  it("throttles one address, with Retry-After, and one row's reads to one every few seconds", async () => {
    const same = ip();
    const body = { key: KEY, rebookedAtMs: Date.now() - 60_000 };
    await post({ ip: same, body });
    await post({ ip: same, body });
    expect(mocks.listRange).toHaveBeenCalledTimes(1);
    let limited: Response | undefined;
    for (let i = 0; i < 40 && !limited; i++) {
      const res = await post({ ip: same, body });
      if (res.status === 429) limited = res;
    }
    expect(limited?.status).toBe(429);
    expect(Number(limited?.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await limited?.json()).toMatchObject({ error: "rate_limited" });
  });
});
