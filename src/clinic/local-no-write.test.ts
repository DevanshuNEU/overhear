// @vitest-environment node
// A local copy only reads the clinic's schedule. The Open Dental writer must never run there, and it must never be able
// to reach the clinic's stored keys. Nothing here touches the network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTestDb } from "@/db/testing";
import { appointmentSlots, patients, providers } from "@/db/schema";
import { zonedInstant } from "@/lib/clinic-time";
import { resetGatesForTests } from "@/schedule/opendental/client";
import { createWritableFakeOpenDental } from "./opendental-fake";
import { createOpenDentalWriter } from "./opendental-writer";
import { makeClinicService } from "./service";
import { resolveOdKeys, resolveWriterOdKeys } from "./od-keys";

const KEYS = { developerKey: "DEVKEY-secret-123", customerKey: "CUSTKEY-secret-456" };
const ROOT = path.join(__dirname, "..", "..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

let ctx: Awaited<ReturnType<typeof createTestDb>> | undefined;
let home: string | undefined;

beforeEach(() => {
  resetGatesForTests();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await ctx?.close();
  ctx = undefined;
  if (home) fs.rmSync(home, { recursive: true, force: true });
  home = undefined;
});

async function seed() {
  ctx = await createTestDb();
  const db = ctx.db;
  const [prov] = await db.insert(providers).values({ name: "Dr. Lee", specialty: "Family", odProvNum: 7, odOp: 3 }).returning();
  const [slot] = await db.insert(appointmentSlots).values({ providerId: prov.id, startsAt: zonedInstant(2026, 12, 14, 10) }).returning();
  const [pat] = await db.insert(patients).values({ name: "Jordan Ellis", dob: "1985-03-14" }).returning();
  return { db, slot, pat };
}

describe("local mode never writes to Open Dental", () => {
  it("the writer cannot be made, and sends no request", () => {
    vi.stubEnv("OVERHEAR_LOCAL", "1");
    const fetchSpy = vi.fn();
    expect(() => createOpenDentalWriter({ db: {}, keys: KEYS, fetch: fetchSpy as unknown as typeof fetch })).toThrow(/local copy/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a writer made before the switch to local mode still sends nothing, for book, reschedule and cancel", async () => {
    const { db, slot, pat } = await seed();
    const fake = createWritableFakeOpenDental({ developerKey: KEYS.developerKey, customerKey: KEYS.customerKey });
    const fetchSpy = vi.fn(fake.fetch);
    const writer = createOpenDentalWriter({ db, keys: KEYS, fetch: fetchSpy as unknown as typeof fetch, sleep: async () => {}, minGapMs: 0 });
    vi.stubEnv("OVERHEAR_LOCAL", "1");
    const booked = await writer.bookAppointment("c1", pat.id, slot.id);
    expect(booked.ok).toBe(false);
    expect((await writer.cancelAppointment("c1", "1000", pat.id)).ok).toBe(false);
    expect((await writer.rescheduleAppointment("c1", "1000", slot.id, pat.id)).ok).toBe(false);
    expect(fake.writes).toHaveLength(0);
  });

  it("the clinic service refuses every change on the Open Dental backend and sends no request", async () => {
    const { db, slot, pat } = await seed();
    const fake = createWritableFakeOpenDental({ developerKey: KEYS.developerKey, customerKey: KEYS.customerKey });
    const fetchSpy = vi.fn(fake.fetch);
    const writer = createOpenDentalWriter({ db, keys: KEYS, fetch: fetchSpy as unknown as typeof fetch, sleep: async () => {}, minGapMs: 0 });
    const svc = makeClinicService(db, undefined, { backend: "opendental", writer });
    await svc.verifyPatient("c1", { name: "Jordan Ellis", dob: "1985-03-14" });
    vi.stubEnv("OVERHEAR_LOCAL", "1");
    expect((await svc.bookAppointment("c1", { patientId: pat.id, slotId: slot.id })).result).toMatchObject({ ok: false, error: "schedule_unavailable" });
    expect((await svc.cancelAppointment("c1", { appointmentId: "1000" })).result.ok).toBe(false);
    expect((await svc.rescheduleAppointment("c1", { appointmentId: "1000", newSlotId: slot.id })).result.ok).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("the writer's keys refuse in local mode even when env keys are set", async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "od-writer-"));
    const env = { OVERHEAR_LOCAL: "1", OVERHEAR_HOME: home, OD_DEVELOPER_KEY: "dev1", OD_CUSTOMER_KEY: "cust1" };
    await expect(resolveWriterOdKeys(env)).rejects.toThrow(/only reads/);
    await expect(resolveWriterOdKeys({ OVERHEAR_LOCAL: "1", OVERHEAR_HOME: home })).rejects.toThrow(/only reads/);
  });

  it("the reader's keys still resolve in local mode", async () => {
    expect(await resolveOdKeys({ OVERHEAR_LOCAL: "1", OD_DEVELOPER_KEY: "dev1", OD_CUSTOMER_KEY: "cust1" })).toEqual({ developerKey: "dev1", customerKey: "cust1" });
  });
});

describe("the hosted demo writer still works", () => {
  it("takes its keys from the env and books through the fake", async () => {
    const { db, slot, pat } = await seed();
    const keys = await resolveWriterOdKeys({ OD_DEVELOPER_KEY: KEYS.developerKey, OD_CUSTOMER_KEY: KEYS.customerKey });
    expect(keys).toEqual(KEYS);
    const fake = createWritableFakeOpenDental({ developerKey: KEYS.developerKey, customerKey: KEYS.customerKey });
    const writer = createOpenDentalWriter({ db, keys, fetch: fake.fetch, sleep: async () => {}, minGapMs: 0 });
    const svc = makeClinicService(db, undefined, { backend: "opendental", writer });
    await svc.verifyPatient("c1", { name: "Jordan Ellis", dob: "1985-03-14" });
    expect((await svc.bookAppointment("c1", { patientId: pat.id, slotId: slot.id })).result).toEqual({ ok: true, appointmentId: "1000" });
    expect(fake.writes.length).toBeGreaterThan(0);
  });

  it("never falls back to the keys file", async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "od-writer-"));
    await expect(resolveWriterOdKeys({ OVERHEAR_HOME: home })).rejects.toThrow();
    await expect(resolveWriterOdKeys({ OVERHEAR_HOME: home, OD_DEVELOPER_KEY: "dev1" })).rejects.toThrow();
  });
});

describe("the writer cannot reach the local key file", () => {
  const writer = read("src/clinic/opendental-writer.ts");
  const service = read("src/clinic/service.ts");
  const odKeys = read("src/clinic/od-keys.ts");

  it("the writer imports neither od-keys nor the key reader, and names no key file", () => {
    expect(writer).not.toMatch(/od-keys/);
    expect(writer).not.toMatch(/readOpenDentalKeys|openDentalKeysPath|KEYS_FILE|opendental\.json|OVERHEAR_HOME|local-store/);
    const fromKeys = [...writer.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']@\/schedule\/opendental\/keys["']/g)].flatMap((m) => m[1].split(",").map((s) => s.trim().replace(/^type\s+/, "")));
    expect(fromKeys.sort()).toEqual(["OpenDentalKeys", "isOpenDentalKeyShaped"]);
  });

  it("the service gets the writer's keys from the writer resolver only", () => {
    expect(service).toMatch(/resolveWriterOdKeys/);
    expect(service).not.toMatch(/\bresolveOdKeys\b/);
  });

  it("the writer resolver never calls the key reader", () => {
    const body = odKeys.slice(odKeys.indexOf("export async function resolveWriterOdKeys"), odKeys.indexOf("/** True when usable"));
    expect(body.length).toBeGreaterThan(100);
    expect(body).not.toMatch(/readOpenDentalKeys|resolveOdKeys/);
  });
});
