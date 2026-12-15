// @vitest-environment node
// Retiring a demo patient on Open Dental (retirePatient in the writer), on the in-memory fake. Nothing touches the network.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb } from "@/db/testing";
import { appointmentSlots, appointments, odWriteAttempts, patients, providers } from "@/db/schema";
import { zonedInstant } from "@/lib/clinic-time";
import { resetGatesForTests } from "@/schedule/opendental/client";
import { createWritableFakeOpenDental, type WritableFakeOpenDental } from "./opendental-fake";
import { createOpenDentalWriter, patientTag } from "./opendental-writer";
import { makeClinicService, retireOpenDentalPatient } from "./service";
import { retirePersonas } from "@/demo/ensure";
import { retiredKey } from "@/demo/retired";

const KEYS = { developerKey: "DEVKEY-secret-123", customerKey: "CUSTKEY-secret-456" };
const NAME = { name: "Pat Retired", dob: "1990-01-02" };

let ctx: Awaited<ReturnType<typeof createTestDb>> | undefined;
let fake: WritableFakeOpenDental;
beforeEach(() => {
  resetGatesForTests();
  fake = createWritableFakeOpenDental({ developerKey: KEYS.developerKey, customerKey: KEYS.customerKey });
});
afterEach(() => {
  const open = ctx;
  ctx = undefined;
  return open?.close();
});
const db = () => ctx!.db;

async function setup() {
  ctx = await createTestDb();
  const [prov] = await db().insert(providers).values({ name: "Dr. Lee", specialty: "Family", odProvNum: 7, odOp: 3 }).returning();
  const slots = await db().insert(appointmentSlots).values([10, 13].map((h) => ({ providerId: prov.id, startsAt: zonedInstant(2026, 12, 14, h) }))).returning();
  const [pat] = await db().insert(patients).values(NAME).returning();
  const writer = createOpenDentalWriter({ db: db(), keys: KEYS, fetch: fake.fetch, sleep: async () => {}, minGapMs: 0 });
  const svc = makeClinicService(db(), undefined, { backend: "opendental", writer });
  await svc.verifyPatient("c1", NAME);
  const booked = (await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id })).result;
  expect(booked.ok).toBe(true);
  const retire = () => retirePersonas(db(), [{ sha256: retiredKey(NAME.name, NAME.dob) }], (d, id, nums, apts) => retireOpenDentalPatient(d, id, nums, apts, { writer }));
  return { writer, slots, pat, retire };
}

const aptsOf = async () => (await db().select().from(appointments)).map((a) => ({ aptNum: a.odAptNum as number, odTag: a.odTag, odPatNum: a.odPatNum }));

describe("retiring a patient on Open Dental", () => {
  it("breaks the tagged appointment and renames the patient to a placeholder, keeping our tag", async () => {
    const { writer, pat } = await setup();
    const out = await writer.retirePatient(pat.id, [500], await aptsOf());
    expect(out).toEqual({ ok: true, freed: [1000] });
    expect(fake.appointment(1000)?.AptStatus).toBe("Broken");
    expect(fake.patient(500)).toMatchObject({ FName: "Retired", LName: "Demo Patient", Birthdate: "1900-01-01", ChartNumber: patientTag(pat.id) });
    const put = fake.writes.filter((w) => w.method === "PUT" && w.path === "/patients/500");
    expect(put).toHaveLength(1);
    expect(Object.keys(put[0].body).sort()).toEqual(["Birthdate", "FName", "LName"]);
    expect(fake.patient(500)?.FName).not.toBe("Pat");
    expect(fake.patient(500)?.Birthdate).not.toBe(NAME.dob);
  });

  it("is safe to run twice: the second run changes nothing", async () => {
    const { writer, pat } = await setup();
    await writer.retirePatient(pat.id, [500], await aptsOf());
    const before = fake.writes.length;
    expect(await writer.retirePatient(pat.id, [500], await aptsOf())).toEqual({ ok: true, freed: [1000] });
    expect(fake.writes.length).toBe(before);
  });

  it("leaves a patient row that is not ours alone (a reset reused the number), and treats a missing one as done", async () => {
    const { writer, pat } = await setup();
    fake.addPatient({ PatNum: 500, FName: "Someone", LName: "Else", Birthdate: "1980-01-01", ChartNumber: "other" });
    expect((await writer.retirePatient(pat.id, [500], [])).ok).toBe(true);
    expect(fake.patient(500)?.FName).toBe("Someone");
    fake.removePatient(500);
    expect((await writer.retirePatient(pat.id, [500], [])).ok).toBe(true);
  });

  it("does not break or free an appointment that is not ours", async () => {
    const { writer, pat } = await setup();
    const out = await writer.retirePatient(pat.id, [500], [{ aptNum: 1000, odTag: "overhear-demo:ffffff", odPatNum: 500 }]);
    expect(out).toEqual({ ok: true, freed: [] });
    expect(fake.appointment(1000)?.AptStatus).toBe("Scheduled");
  });

  it("reports ok: false when Open Dental refuses or is unreachable, and retirePersonas then keeps the local rows", async () => {
    const { retire } = await setup();
    await db().update(patients).set({ odPatNum: 500 });
    fake.scriptWrite({ status: 400 }); // the Break is refused
    await retire();
    expect(await db().select().from(patients)).toHaveLength(1);
    expect(await db().select().from(appointments)).toHaveLength(1);
    await retire(); // Open Dental is back: the Break and the rename are attempts 2 and 3, the last of the day
    expect(await db().select().from(patients)).toHaveLength(0);
  });

  it("through setup: Open Dental is cleaned, then the local rows go and the slot reopens", async () => {
    const { slots, retire } = await setup();
    await db().update(patients).set({ odPatNum: 500 });
    await retire();
    expect(fake.patient(500)?.FName).toBe("Retired");
    expect(fake.appointment(1000)?.AptStatus).toBe("Broken");
    expect(await db().select().from(patients)).toHaveLength(0);
    expect(await db().select().from(appointments)).toHaveLength(0);
    const [slot] = (await db().select().from(appointmentSlots)).filter((s) => s.id === slots[0].id);
    expect(slot.status).toBe("open");
  });

  it("is refused in local mode and without keys: ok: false, nothing sent", async () => {
    const { pat } = await setup();
    const saved = { ...process.env };
    delete process.env.OD_DEVELOPER_KEY;
    delete process.env.OD_CUSTOMER_KEY;
    try {
      expect(await retireOpenDentalPatient(db(), pat.id, [500], [])).toEqual({ ok: false });
      const writer = createOpenDentalWriter({ db: db(), keys: KEYS, fetch: fake.fetch });
      process.env.OVERHEAR_LOCAL = "1";
      expect(await retireOpenDentalPatient(db(), pat.id, [500], [], { writer })).toEqual({ ok: false });
    } finally {
      process.env = saved;
    }
    expect(fake.writes.filter((w) => w.path.startsWith("/patients/"))).toHaveLength(0);
  });

  it("a PUT that always fails stops after 3 attempts in a day, keeps the local rows, and visitors can still book", async () => {
    const { slots, retire } = await setup(); // the booking above took 2 attempts (patient, book)
    await db().update(patients).set({ odPatNum: 500 });
    fake.setStatus(1000, "Broken"); // only the patient rename is left to fail
    fake.scriptWrite(...Array.from({ length: 3 }, () => ({ status: 400 })));
    for (let i = 0; i < 6; i++) await retire(); // six setup windows
    const attempts = (await db().select().from(odWriteAttempts)).filter((a) => a.callId.startsWith("retire:"));
    expect(attempts).toHaveLength(3);
    expect(await db().select().from(patients)).toHaveLength(1); // rows kept, still unverifiable
    expect(fake.patient(500)?.FName).not.toBe("Retired");
    // A visitor's booking still goes through.
    const writer = createOpenDentalWriter({ db: db(), keys: KEYS, fetch: fake.fetch, sleep: async () => {}, minGapMs: 0 });
    const svc = makeClinicService(db(), undefined, { backend: "opendental", writer });
    await db().insert(patients).values({ name: "Visitor One", dob: "1999-09-09" });
    await svc.verifyPatient("v1", { name: "Visitor One", dob: "1999-09-09" });
    const [visitor] = await db().select().from(patients).where(eq(patients.name, "Visitor One"));
    const out = (await svc.bookAppointment("v1", { patientId: visitor.id, slotId: slots[1].id })).result;
    expect(out.ok).toBe(true);
  });

  it("never takes the day's count into the last 5 of the cap", async () => {
    ctx = await createTestDb();
    const [pat] = await db().insert(patients).values(NAME).returning();
    const writer = createOpenDentalWriter({ db: db(), keys: KEYS, fetch: fake.fetch, sleep: async () => {}, minGapMs: 0, dailyCap: 10 });
    await db().insert(odWriteAttempts).values(Array.from({ length: 5 }, (_, i) => ({ callId: `visitor${i}`, kind: "book" as const })));
    fake.addPatient({ PatNum: 500, FName: "Pat", LName: "Retired", Birthdate: NAME.dob, ChartNumber: patientTag(pat.id) });
    expect(await writer.retirePatient(pat.id, [500], [])).toEqual({ ok: false });
    expect(fake.patient(500)?.FName).toBe("Pat");
    expect(fake.writes).toHaveLength(0);
  });
});
