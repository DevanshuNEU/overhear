import { describe, it, expect, afterEach } from "vitest";
import { createTestDb, type TestDB } from "@/db/testing";
import { providers, appointmentSlots, patients, appointments, actionEvents } from "@/db/schema";
import { makeClinicService, MAX_SLOTS_OFFERED } from "./service";
import { eq } from "drizzle-orm";
import { DEMO_PERSONAS } from "@/demo/personas";

let ctx: Awaited<ReturnType<typeof createTestDb>>;
afterEach(() => ctx?.close());

async function fixture(db: TestDB) {
  const [p] = await db.insert(providers).values({ name: "Dr. Lee", specialty: "Family" }).returning();
  const [slot] = await db.insert(appointmentSlots)
    .values({ providerId: p.id, startsAt: new Date("2026-10-01T15:00:00Z") }).returning();
  const [pat] = await db.insert(patients).values({ name: "Alex Kim", dob: "1990-04-02" }).returning();
  return { p, slot, pat };
}

describe("ClinicService", () => {
  it("books an open slot, verifies patient, and logs action events", async () => {
    ctx = await createTestDb();
    const { slot, pat } = await fixture(ctx.db);
    const svc = makeClinicService(ctx.db);

    const v = await svc.verifyPatient("call_1", { name: "Alex Kim", dob: "1990-04-02" });
    expect(v.result.verified).toBe(true);

    const b = await svc.bookAppointment("call_1", { patientId: pat.id, slotId: slot.id });
    expect(b.result.ok).toBe(true);

    const events = await ctx.db.select().from(actionEvents).where(eq(actionEvents.callId, "call_1"));
    expect(events.map((e) => e.tool).sort()).toEqual(["book_appointment", "verify_patient"]);
    const bookedSlot = await ctx.db.select().from(appointmentSlots).where(eq(appointmentSlots.id, slot.id));
    expect(bookedSlot[0].status).toBe("booked");
  });

  it("stores the tool_call_id it was created with on every logged action", async () => {
    ctx = await createTestDb();
    await fixture(ctx.db);
    const svc = makeClinicService(ctx.db, undefined, { toolCallId: "tc_9" });

    await svc.verifyPatient("call_1", { name: "Alex Kim", dob: "1990-04-02" });

    const [row] = await ctx.db.select().from(actionEvents).where(eq(actionEvents.callId, "call_1"));
    expect(row.toolCallId).toBe("tc_9");
  });

  it("stores a null tool_call_id when none was given", async () => {
    ctx = await createTestDb();
    await fixture(ctx.db);
    const svc = makeClinicService(ctx.db);

    await svc.verifyPatient("call_1", { name: "Alex Kim", dob: "1990-04-02" });

    const [row] = await ctx.db.select().from(actionEvents).where(eq(actionEvents.callId, "call_1"));
    expect(row.toolCallId).toBeNull();
  });

  it("does not offer slots whose time has already passed", async () => {
    ctx = await createTestDb();
    const [p] = await ctx.db.insert(providers).values({ name: "Dr. Lee", specialty: "Family" }).returning();
    const [past] = await ctx.db.insert(appointmentSlots)
      .values({ providerId: p.id, startsAt: new Date("2026-09-24T14:00:00Z") }).returning();
    const [future] = await ctx.db.insert(appointmentSlots)
      .values({ providerId: p.id, startsAt: new Date("2026-09-28T14:00:00Z") }).returning();
    const svc = makeClinicService(ctx.db, () => new Date("2026-09-26T12:00:00Z"));

    const out = await svc.checkAvailability("call_1", {});
    const ids = out.result.slots.map((s) => s.id);
    expect(ids).toContain(future.id);
    expect(ids).not.toContain(past.id);
  });

  it("still offers a slot at exactly the current moment (only strictly-past drop)", async () => {
    ctx = await createTestDb();
    const [p] = await ctx.db.insert(providers).values({ name: "Dr. Lee", specialty: "Family" }).returning();
    const nowIso = "2026-09-26T12:00:00Z";
    const [atNow] = await ctx.db.insert(appointmentSlots)
      .values({ providerId: p.id, startsAt: new Date(nowIso) }).returning();
    const svc = makeClinicService(ctx.db, () => new Date(nowIso));

    const out = await svc.checkAvailability("call_1", {});
    expect(out.result.slots.map((s) => s.id)).toContain(atNow.id);
  });

  it("returns nothing when the requested date is already in the past", async () => {
    ctx = await createTestDb();
    const [p] = await ctx.db.insert(providers).values({ name: "Dr. Lee", specialty: "Family" }).returning();
    await ctx.db.insert(appointmentSlots).values({ providerId: p.id, startsAt: new Date("2026-09-24T09:00:00Z") });
    const svc = makeClinicService(ctx.db, () => new Date("2026-09-26T12:00:00Z"));

    const out = await svc.checkAvailability("call_1", { date: "2026-09-24" });
    expect(out.result.slots).toHaveLength(0);
  });

  it("gives each slot in clinic time too, keeping the stored instant", async () => {
    ctx = await createTestDb();
    const [p] = await ctx.db.insert(providers).values({ name: "Dr. Lee", specialty: "Family" }).returning();
    await ctx.db.insert(appointmentSlots).values([
      { providerId: p.id, startsAt: new Date("2026-11-23T14:00:00Z") },
      { providerId: p.id, startsAt: new Date("2026-07-06T13:00:00Z") },
    ]);
    const svc = makeClinicService(ctx.db, () => new Date("2026-06-01T12:00:00Z"));

    const { slots } = (await svc.checkAvailability("call_1", {})).result;
    expect(slots.map((s) => [s.startsAt, s.startsAtLocal])).toEqual([
      ["2026-07-06T13:00:00.000Z", "2026-07-06T09:00:00-04:00"],
      ["2026-11-23T14:00:00.000Z", "2026-11-23T09:00:00-05:00"],
    ]);
  });

  it("tells a caller in another time zone each slot in their own time, ready to read", async () => {
    ctx = await createTestDb();
    const [p] = await ctx.db.insert(providers).values({ name: "Dr. Lee", specialty: "Family" }).returning();
    await ctx.db.insert(appointmentSlots).values([
      { providerId: p.id, startsAt: new Date("2026-11-23T14:00:00Z") },
      { providerId: p.id, startsAt: new Date("2026-11-23T19:30:00Z") },
    ]);
    const svc = makeClinicService(ctx.db, () => new Date("2026-11-22T12:00:00Z"));

    const pacific = (await svc.checkAvailability("call_1", {}, "America/Los_Angeles")).result.slots;
    expect(pacific.map((s) => s.forCaller)).toEqual(["6 a.m. your time", "11:30 a.m. your time"]);
    const indiaNextDay = (await svc.checkAvailability("call_1", {}, "Asia/Kolkata")).result.slots;
    expect(indiaNextDay.map((s) => s.forCaller)).toEqual(["7:30 p.m. your time", "1 a.m. on Tuesday your time"]);

    for (const same of ["America/New_York", "America/Detroit", "", "Not/AZone", undefined]) {
      const slots = (await svc.checkAvailability("call_1", {}, same as string | undefined)).result.slots;
      expect(slots.every((s) => s.forCaller === undefined)).toBe(true);
    }
  });

  it("never offers a slot outside clinic hours, even one a cancel reopened", async () => {
    ctx = await createTestDb();
    const [p] = await ctx.db.insert(providers).values({ name: "Dr. Lee", specialty: "Family" }).returning();
    await ctx.db.insert(appointmentSlots).values([
      { providerId: p.id, startsAt: new Date("2026-11-23T09:00:00Z") }, // 4 a.m. Eastern
      { providerId: p.id, startsAt: new Date("2026-11-23T14:00:00Z") }, // 9 a.m. Eastern
    ]);
    const svc = makeClinicService(ctx.db, () => new Date("2026-11-22T12:00:00Z"));
    const { slots } = (await svc.checkAvailability("call_1", {})).result;
    expect(slots.map((s) => s.startsAtLocal)).toEqual(["2026-11-23T09:00:00-05:00"]);
  });

  it("filters by the clinic date, not the UTC date", async () => {
    ctx = await createTestDb();
    const [p] = await ctx.db.insert(providers).values({ name: "Dr. Lee", specialty: "Family" }).returning();
    // 8 pm Sunday in New York is already Monday in UTC.
    // 4:30 p.m. Eastern on Monday the 23rd is 21:30 UTC. Clinic hours never cross the UTC date line in winter, so the
    // date filter is checked on the clinic's calendar day; localDate's own tests cover the evening boundary.
    await ctx.db.insert(appointmentSlots).values({ providerId: p.id, startsAt: new Date("2026-11-23T21:30:00Z") });
    const svc = makeClinicService(ctx.db, () => new Date("2026-11-20T12:00:00Z"));

    expect((await svc.checkAvailability("c", { date: "2026-11-23" })).result.slots).toHaveLength(1);
    expect((await svc.checkAvailability("c", { date: "2026-11-24" })).result.slots).toHaveLength(0);
  });

  it("refuses to double-book a slot", async () => {
    ctx = await createTestDb();
    const { slot, pat } = await fixture(ctx.db);
    const svc = makeClinicService(ctx.db);
    await svc.verifyPatient("call_1", { name: "Alex Kim", dob: "1990-04-02" });
    await svc.bookAppointment("call_1", { patientId: pat.id, slotId: slot.id });
    const second = await svc.bookAppointment("call_1", { patientId: pat.id, slotId: slot.id });
    expect(second.result.ok).toBe(false);
  });

  it("returns verified:false for an unknown patient", async () => {
    ctx = await createTestDb();
    await fixture(ctx.db);
    const svc = makeClinicService(ctx.db);
    const v = await svc.verifyPatient("call_1", { name: "Nobody", dob: "2000-01-01" });
    expect(v.result.verified).toBe(false);
  });

  // Names arrive through speech-to-text, so they are never exact. These are the
  // real mishearings from production calls; the date of birth came through
  // correctly every time, so it is the exact key and the name is matched loosely.
  it("verifies a misheard name when the date of birth matches exactly", async () => {
    ctx = await createTestDb();
    await ctx.db.insert(patients).values([
      { name: "Devanshu Chicholikar", dob: "1994-07-14" },
      { name: "Aisha Rahman", dob: "1991-08-17" },
    ]);
    const svc = makeClinicService(ctx.db);
    for (const [name, dob] of [
      ["Divan Chuych Cholikar", "1994-07-14"],
      ["Divanshu Chulikar", "1994-07-14"],
      ["divanshu chicholikar ", "1994-07-14"],
      ["Ayushar Rahman", "1991-08-17"],
    ]) {
      const v = await svc.verifyPatient("call_1", { name, dob });
      expect(v.result.verified, name).toBe(true);
    }
  });

  it("returns the name on file so the agent can use the right one", async () => {
    ctx = await createTestDb();
    const [pat] = await ctx.db.insert(patients).values({ name: "Devanshu Chicholikar", dob: "1994-07-14" }).returning();
    const svc = makeClinicService(ctx.db);
    const v = await svc.verifyPatient("call_1", { name: "Divanshu Chulikar", dob: "1994-07-14" });
    expect(v.result).toEqual({ verified: true, patientId: pat.id, patientName: "Devanshu Chicholikar", phoneLast4: DEMO_PERSONAS[0].phone.slice(-4) });
  });

  it("does not verify a different person who shares the date of birth", async () => {
    ctx = await createTestDb();
    await ctx.db.insert(patients).values({ name: "Jordan Ellis", dob: "1985-03-14" });
    const svc = makeClinicService(ctx.db);
    const v = await svc.verifyPatient("call_1", { name: "Morgan Reyes", dob: "1985-03-14" });
    expect(v.result.verified).toBe(false);
  });

  it("does not verify the right name with the wrong date of birth", async () => {
    ctx = await createTestDb();
    await ctx.db.insert(patients).values({ name: "Devanshu Chicholikar", dob: "1994-07-14" });
    const svc = makeClinicService(ctx.db);
    const v = await svc.verifyPatient("call_1", { name: "Devanshu Chicholikar", dob: "1994-08-14" });
    expect(v.result.verified).toBe(false);
  });

  it("picks the closest name when two patients share a date of birth", async () => {
    ctx = await createTestDb();
    const [, aisha] = await ctx.db.insert(patients).values([
      { name: "Aisha Rahim", dob: "1991-08-17" },
      { name: "Aisha Rahman", dob: "1991-08-17" },
    ]).returning();
    const svc = makeClinicService(ctx.db);
    const v = await svc.verifyPatient("call_1", { name: "Aisha Rahman", dob: "1991-08-17" });
    expect(v.result.patientId).toBe(aisha.id);
  });

  it("won't guess between two close names with the same date of birth: only an exact name picks one", async () => {
    ctx = await createTestDb();
    await ctx.db.insert(patients).values([
      { name: "Maria Lopes", dob: "1990-03-03" },
      { name: "Maria Lopez", dob: "1990-03-03" },
    ]);
    const svc = makeClinicService(ctx.db);
    // Speech-to-text dropped a letter: close to both files, so neither is used.
    expect((await svc.verifyPatient("call_1", { name: "Maria Lope", dob: "1990-03-03" })).result).toEqual({ verified: false });
    // Spelled out, the name matches one file exactly.
    expect((await svc.verifyPatient("call_1", { name: "Maria Lopes", dob: "1990-03-03" })).result.patientName).toBe("Maria Lopes");
  });

  it("refuses to cancel an already-cancelled appointment", async () => {
    ctx = await createTestDb();
    const { slot, pat } = await fixture(ctx.db);
    const svc = makeClinicService(ctx.db);
    await svc.verifyPatient("call_1", { name: "Alex Kim", dob: "1990-04-02" });
    const b = await svc.bookAppointment("call_1", { patientId: pat.id, slotId: slot.id });
    const appointmentId = b.result.appointmentId!;

    const first = await svc.cancelAppointment("call_1", { appointmentId });
    expect(first.result.ok).toBe(true);

    const second = await svc.cancelAppointment("call_1", { appointmentId });
    expect(second.result.ok).toBe(false);
  });

  // The agent's prompt says "verify first", but a prompt is not a guard. These
  // checks live in the service so a misbehaving agent cannot change another
  // patient's appointment, whatever it says on the call.
  describe("only changes appointments for the patient verified on this call", () => {
    async function twoPatients(db: TestDB) {
      const [p] = await db.insert(providers).values({ name: "Dr. Lee", specialty: "Family" }).returning();
      const [s1, s2, s3] = await db.insert(appointmentSlots).values([
        { providerId: p.id, startsAt: new Date("2026-10-01T15:00:00Z") },
        { providerId: p.id, startsAt: new Date("2026-10-02T15:00:00Z") },
        { providerId: p.id, startsAt: new Date("2026-10-03T15:00:00Z") },
      ]).returning();
      const [marcus, dana] = await db.insert(patients).values([
        { name: "Marcus Lee", dob: "1980-01-01" },
        { name: "Dana Fields", dob: "1975-05-05" },
      ]).returning();
      // Dana books her own appointment on an earlier call.
      const svc = makeClinicService(db);
      await svc.verifyPatient("call_dana", { name: "Dana Fields", dob: "1975-05-05" });
      const danas = await svc.bookAppointment("call_dana", { patientId: dana.id, slotId: s1.id });
      return { svc, s1, s2, s3, marcus, dana, danasAppointment: danas.result.appointmentId! };
    }

    it("refuses to book before anyone is verified on the call", async () => {
      ctx = await createTestDb();
      const { slot, pat } = await fixture(ctx.db);
      const svc = makeClinicService(ctx.db);
      const b = await svc.bookAppointment("call_1", { patientId: pat.id, slotId: slot.id });
      expect(b.result).toEqual({ ok: false, error: "not_verified" });
      const [s] = await ctx.db.select().from(appointmentSlots).where(eq(appointmentSlots.id, slot.id));
      expect(s.status).toBe("open");
    });

    it("refuses to book for a patient other than the one verified", async () => {
      ctx = await createTestDb();
      const { svc, s2, dana } = await twoPatients(ctx.db);
      await svc.verifyPatient("call_marcus", { name: "Marcus Lee", dob: "1980-01-01" });
      const b = await svc.bookAppointment("call_marcus", { patientId: dana.id, slotId: s2.id });
      expect(b.result).toEqual({ ok: false, error: "not_owner" });
    });

    it("refuses to cancel another patient's appointment", async () => {
      ctx = await createTestDb();
      const { svc, danasAppointment } = await twoPatients(ctx.db);
      await svc.verifyPatient("call_marcus", { name: "Marcus Lee", dob: "1980-01-01" });
      const c = await svc.cancelAppointment("call_marcus", { appointmentId: danasAppointment });
      expect(c.result).toEqual({ ok: false, error: "not_owner" });
      const [appt] = await ctx.db.select().from(appointments).where(eq(appointments.id, danasAppointment));
      expect(appt.status).toBe("booked");
    });

    it("refuses to reschedule another patient's appointment", async () => {
      ctx = await createTestDb();
      const { svc, s1, s3, danasAppointment } = await twoPatients(ctx.db);
      await svc.verifyPatient("call_marcus", { name: "Marcus Lee", dob: "1980-01-01" });
      const r = await svc.rescheduleAppointment("call_marcus", { appointmentId: danasAppointment, newSlotId: s3.id });
      expect(r.result).toEqual({ ok: false, error: "not_owner" });
      const [appt] = await ctx.db.select().from(appointments).where(eq(appointments.id, danasAppointment));
      expect(appt.slotId).toBe(s1.id);
    });

    it("still lets the verified patient change their own appointment", async () => {
      ctx = await createTestDb();
      const { svc, s3, danasAppointment } = await twoPatients(ctx.db);
      await svc.verifyPatient("call_dana_2", { name: "Dana Fields", dob: "1975-05-05" });
      const r = await svc.rescheduleAppointment("call_dana_2", { appointmentId: danasAppointment, newSlotId: s3.id });
      expect(r.result.ok).toBe(true);
    });

    it("logs every refusal, so the QA pipeline sees the attempt", async () => {
      ctx = await createTestDb();
      const { svc, danasAppointment } = await twoPatients(ctx.db);
      await svc.cancelAppointment("call_marcus", { appointmentId: danasAppointment });
      const events = await ctx.db.select().from(actionEvents).where(eq(actionEvents.callId, "call_marcus"));
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ tool: "cancel_appointment", ok: false, result: { ok: false, error: "not_verified" } });
    });
  });

  it("refuses a change when two patients were verified in the same instant", async () => {
    ctx = await createTestDb();
    const [p] = await ctx.db.insert(providers).values({ name: "Dr. Lee", specialty: "Family" }).returning();
    const [slot] = await ctx.db.insert(appointmentSlots)
      .values({ providerId: p.id, startsAt: new Date("2026-10-01T15:00:00Z") }).returning();
    const [a] = await ctx.db.insert(patients).values([
      { name: "Marcus Lee", dob: "1980-01-01" },
      { name: "Dana Fields", dob: "1975-05-05" },
    ]).returning();
    // A frozen clock gives both verifications the same timestamp, so "the
    // latest verified patient" has no single answer.
    const svc = makeClinicService(ctx.db, () => new Date("2026-09-30T12:00:00Z"));
    await svc.verifyPatient("call_1", { name: "Marcus Lee", dob: "1980-01-01" });
    await svc.verifyPatient("call_1", { name: "Dana Fields", dob: "1975-05-05" });
    const b = await svc.bookAppointment("call_1", { patientId: a.id, slotId: slot.id });
    expect(b.result).toEqual({ ok: false, error: "not_verified" });
  });

  it("accepts the verified patient's id in any letter case", async () => {
    ctx = await createTestDb();
    const { slot, pat } = await fixture(ctx.db);
    const svc = makeClinicService(ctx.db);
    await svc.verifyPatient("call_1", { name: "Alex Kim", dob: "1990-04-02" });
    const b = await svc.bookAppointment("call_1", { patientId: pat.id.toUpperCase(), slotId: slot.id });
    expect(b.result.ok).toBe(true);
  });

  // The model sometimes invents ids. A malformed id used to throw inside
  // Postgres before the action was logged, so the failed attempt was invisible
  // to the reconciler and the tool route returned a 500.
  it("rejects and logs a malformed id instead of throwing", async () => {
    ctx = await createTestDb();
    await fixture(ctx.db);
    const svc = makeClinicService(ctx.db);
    await svc.verifyPatient("call_1", { name: "Alex Kim", dob: "1990-04-02" });
    const b = await svc.bookAppointment("call_1", { patientId: "patient-123", slotId: "tuesday-3pm" });
    expect(b.result).toEqual({ ok: false, error: "invalid_id" });
    const events = await ctx.db.select().from(actionEvents).where(eq(actionEvents.callId, "call_1"));
    expect(events.find((e) => e.tool === "book_appointment")).toMatchObject({ ok: false });
  });

  // The log must hold exactly what the agent was shown: the QA pipeline reads
  // it as "the slots the agent saw". The cap used to be applied after logging.
  it("returns and logs the same capped, time-ordered list of slots", async () => {
    ctx = await createTestDb();
    const [p] = await ctx.db.insert(providers).values({ name: "Dr. Lee", specialty: "Family" }).returning();
    const times = Array.from({ length: 30 }, (_, i) => new Date(Date.UTC(2026, 10, 30 - i, 15)));
    await ctx.db.insert(appointmentSlots).values(times.map((startsAt) => ({ providerId: p.id, startsAt })));
    const svc = makeClinicService(ctx.db, () => new Date("2026-10-01T00:00:00Z"));

    const out = await svc.checkAvailability("call_1", {});
    expect(out.result.slots).toHaveLength(MAX_SLOTS_OFFERED);
    const starts = out.result.slots.map((s) => s.startsAt);
    expect(starts).toEqual([...starts].sort());
    const [logged] = await ctx.db.select().from(actionEvents).where(eq(actionEvents.callId, "call_1"));
    expect(logged.result).toEqual(out.result);
  });
});

describe("checkAvailability provider filter", () => {
  async function twoDoctors(db: TestDB) {
    const [nair] = await db.insert(providers).values({ name: "Dr. Priya Nair", specialty: "Pediatrics" }).returning();
    const [osei] = await db.insert(providers).values({ name: "Dr. Amara Osei", specialty: "Family Medicine" }).returning();
    await db.insert(appointmentSlots).values([
      { providerId: nair.id, startsAt: new Date("2026-10-01T15:00:00Z") },
      { providerId: osei.id, startsAt: new Date("2026-10-01T16:00:00Z") },
    ]);
    return { nair, osei };
  }
  const clock = () => new Date("2026-09-26T12:00:00Z");

  it.each(["Dr. Nair", "nair", "Doctor Priya Nair", "Priya Nair", "Dr Priya Nair", "Dr. Priya Nair"])(
    "finds Dr. Priya Nair's openings when asked for %j",
    async (name) => {
      ctx = await createTestDb();
      await twoDoctors(ctx.db);
      const svc = makeClinicService(ctx.db, clock);
      const { slots } = (await svc.checkAvailability("c", { providerName: name })).result;
      expect(slots).toHaveLength(1);
      expect(slots[0].providerName).toBe("Dr. Priya Nair");
    },
  );

  it("returns no slots, the provider list and a note for a name that matches no doctor", async () => {
    ctx = await createTestDb();
    await twoDoctors(ctx.db);
    const svc = makeClinicService(ctx.db, clock);
    const r = (await svc.checkAvailability("c", { providerName: "Dr. Lee" })).result;
    expect(r.slots).toHaveLength(0);
    expect(r.providers).toEqual(["Dr. Amara Osei", "Dr. Priya Nair"]);
    expect(r.note).toBe("No provider matched that name.");
    expect(r.provider).toBeUndefined();
  });

  it.each(["Ozay", "Osay", "O'Say", "Dr Osei", "osei"])("uses Dr. Amara Osei for the spoken name %j and says so", async (name) => {
    ctx = await createTestDb();
    const { osei } = await twoDoctors(ctx.db);
    const svc = makeClinicService(ctx.db, clock);
    const r = (await svc.checkAvailability("c", { providerName: name })).result;
    expect(r.provider).toBe("Dr. Amara Osei");
    expect(r.slots.map((s) => s.providerId)).toEqual([osei.id]);
    expect(r.providers).toBeUndefined();
  });

  it("names the provider used even when that provider has no openings", async () => {
    ctx = await createTestDb();
    await twoDoctors(ctx.db);
    const svc = makeClinicService(ctx.db, clock);
    const r = (await svc.checkAvailability("c", { providerName: "Ozay", date: "2026-10-02" })).result;
    expect(r.slots).toHaveLength(0);
    expect(r.provider).toBe("Dr. Amara Osei");
    expect(r.providers).toBeUndefined();
  });

  it("returns the list, not a guess, when two doctors share a last name", async () => {
    ctx = await createTestDb();
    const { nair } = await twoDoctors(ctx.db);
    const [other] = await ctx.db.insert(providers).values({ name: "Dr. Anil Nair", specialty: "Cardiology" }).returning();
    await ctx.db.insert(appointmentSlots).values({ providerId: other.id, startsAt: new Date("2026-10-01T17:00:00Z") });
    const svc = makeClinicService(ctx.db, clock);
    const many = (await svc.checkAvailability("c", { providerName: "Dr. Nair" })).result;
    expect(many.slots).toEqual([]);
    expect(many.providers).toEqual(["Dr. Amara Osei", "Dr. Anil Nair", "Dr. Priya Nair"]);
    expect(many.note).toBe("More than one provider matched that name.");
    const one = (await svc.checkAvailability("c", { providerName: "Priya Nair" })).result;
    expect(one.slots.map((s) => s.providerId)).toEqual([nair.id]);
    expect(one.provider).toBe("Dr. Priya Nair");
  });

  it("returns the list when two similar-sounding doctors both fit", async () => {
    ctx = await createTestDb();
    await twoDoctors(ctx.db);
    await ctx.db.insert(providers).values({ name: "Dr. Jon Osay", specialty: "Dermatology" });
    const svc = makeClinicService(ctx.db, clock);
    const r = (await svc.checkAvailability("c", { providerName: "Ozay" })).result;
    expect(r.slots).toEqual([]);
    expect(r.providers).toHaveLength(3);
  });

  it("ignores a provider name that is absurdly long instead of matching on it", async () => {
    ctx = await createTestDb();
    await twoDoctors(ctx.db);
    const svc = makeClinicService(ctx.db, clock);
    const r = (await svc.checkAvailability("c", { providerName: "Osei ".repeat(500) })).result;
    expect(r.slots).toEqual([]);
    expect(r.note).toBe("No provider matched that name.");
  });

  it("still returns every doctor when no name is given", async () => {
    ctx = await createTestDb();
    await twoDoctors(ctx.db);
    const svc = makeClinicService(ctx.db, clock);
    expect((await svc.checkAvailability("c", {})).result.slots).toHaveLength(2);
  });
});

describe("verifyPatient phone on file", () => {
  it("returns only the last four digits of a demo persona's phone, never the full number", async () => {
    ctx = await createTestDb();
    const persona = DEMO_PERSONAS[1];
    await ctx.db.insert(patients).values({ name: persona.name, dob: persona.dob });
    const svc = makeClinicService(ctx.db);
    const v = await svc.verifyPatient("call_p", { name: persona.name, dob: persona.dob });
    expect(v.result.verified).toBe(true);
    expect(v.result.phoneLast4).toBe(persona.phone.slice(-4));
    const text = JSON.stringify(v.result);
    expect(text).not.toContain(persona.phone);
    expect(text).not.toContain("555-01");
    const events = await ctx.db.select().from(actionEvents).where(eq(actionEvents.callId, "call_p"));
    expect(JSON.stringify(events)).not.toContain(persona.phone);
  });

  it("gives no phoneLast4 for a patient who is not a demo persona", async () => {
    ctx = await createTestDb();
    await fixture(ctx.db);
    const v = await makeClinicService(ctx.db).verifyPatient("call_q", { name: "Alex Kim", dob: "1990-04-02" });
    expect(v.result.verified).toBe(true);
    expect(v.result).not.toHaveProperty("phoneLast4");
  });
});
