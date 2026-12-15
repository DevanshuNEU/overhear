import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { createTestDb } from "@/db/testing";
import { actionEvents, appointmentSlots, appointments, patients, providers, scheduleReads } from "@/db/schema";
import { makeClinicService } from "@/clinic/service";
import { ensureDemoData, retirePersonas, __resetThrottleForTests } from "./ensure";
import { DEMO_PERSONAS } from "./personas";
import { RETIRED_PERSONAS, isRetiredPersona, normalizeName, retiredKey } from "./retired";

let ctx: Awaited<ReturnType<typeof createTestDb>>;
afterEach(() => {
  vi.restoreAllMocks();
  return ctx?.close();
});
beforeEach(() => __resetThrottleForTests());

const at = new Date("2026-09-23T12:00:00Z");
// A made-up retired patient, so the test never spells the real one. Same shape as the real list entry.
const GONE = { name: "Pat Retired", dob: "1990-01-02" };
const LIST = [{ sha256: retiredKey(GONE.name, GONE.dob) }];

const scheduleItem = { ref: "1" } as never;
const settled = (freed: number[] = []) => vi.fn(async () => ({ ok: true as const, freed }));

async function seed(odPatNum: number | null = null) {
  ctx = await createTestDb();
  const [prov] = await ctx.db.insert(providers).values({ name: "Dr. Demo", specialty: "Family Medicine" }).returning();
  const slots = await ctx.db
    .insert(appointmentSlots)
    .values([0, 1, 2, 3].map((i) => ({ providerId: prov.id, startsAt: new Date(`2026-09-25T1${i}:00:00Z`), status: "booked" as const })))
    .returning();
  const [gone, sameName, sameDob] = await ctx.db
    .insert(patients)
    .values([{ ...GONE, odPatNum }, { name: GONE.name, dob: "1990-01-03" }, { name: "Someone Else", dob: GONE.dob }])
    .returning();
  await ctx.db.insert(appointments).values([
    { slotId: slots[0].id, patientId: gone.id, status: "booked", odAptNum: 11, odTag: "overhear-demo:aaaaaa", odPatNum: 500, odCallId: "call_gone" },
    { slotId: slots[1].id, patientId: sameName.id, status: "booked", odAptNum: 12, odCallId: "call_keep" },
    { slotId: slots[2].id, patientId: gone.id, status: "booked", odAptNum: null, odCallId: "call_local" },
    { slotId: slots[3].id, patientId: gone.id, status: "booked", odAptNum: 13, odTag: "overhear-demo:aaaaaa", odPatNum: 500, odCallId: "call_stuck" },
  ]);
  await ctx.db.insert(actionEvents).values([
    { callId: "call_gone", tool: "verify_patient", args: { name: "Pat Retirred", dob: GONE.dob }, result: { verified: true, patientId: gone.id }, ok: true },
    { callId: "call_gone", tool: "book_appointment", args: { slotId: slots[0].id }, result: { ok: true }, ok: true },
    { callId: "call_said", tool: "verify_patient", args: { name: "  pat   retired ", dob: GONE.dob }, result: { verified: false }, ok: true },
    { callId: "call_keep", tool: "verify_patient", args: { name: GONE.name, dob: "1990-01-03" }, result: { verified: true, patientId: sameName.id }, ok: true },
  ]);
  await ctx.db.insert(scheduleReads).values([
    { callId: "call_gone", forSeq: 1, ref: "11", item: scheduleItem },
    { callId: "call_keep", forSeq: 1, ref: "12", item: scheduleItem },
  ]);
  return { slots, gone, sameName, sameDob };
}

const slotStatus = async () => Object.fromEntries((await ctx.db.select().from(appointmentSlots)).map((s) => [s.id, s.status]));

describe("retired personas", () => {
  it("the real list holds one digest and no current persona matches it", () => {
    expect(RETIRED_PERSONAS).toHaveLength(1);
    expect(RETIRED_PERSONAS[0].sha256).toMatch(/^[0-9a-f]{64}$/);
    for (const p of DEMO_PERSONAS) expect(isRetiredPersona(p.name, p.dob)).toBe(false);
  });

  it("matches a name the way the SQL does: trimmed, inner spaces collapsed, any case", () => {
    expect(normalizeName("  Pat   RETIRED ")).toBe("pat retired");
    expect(retiredKey("  pat   retired ", ` ${GONE.dob} `)).toBe(retiredKey(GONE.name, GONE.dob));
  });

  it("removes only that exact name and birth date, with its bookings, request-log rows and schedule reads", async () => {
    const { sameName, sameDob } = await seed();
    await retirePersonas(ctx.db, LIST, settled([11, 13]));

    expect((await ctx.db.select().from(patients)).map((p) => p.id).sort()).toEqual([sameName.id, sameDob.id].sort());
    expect((await ctx.db.select().from(appointments)).map((a) => a.odCallId)).toEqual(["call_keep"]);
    expect((await ctx.db.select().from(actionEvents)).map((e) => e.callId)).toEqual(["call_keep"]);
    expect((await ctx.db.select().from(scheduleReads)).map((r) => r.callId)).toEqual(["call_keep"]);
  });

  it("matches a said name with extra inner spaces and a padded birth date, as retiredKey does", async () => {
    await seed();
    await retirePersonas(ctx.db, LIST, settled());
    expect((await ctx.db.select().from(actionEvents)).map((e) => e.callId)).not.toContain("call_said");
  });

  it("reopens a slot only when the booking had no Open Dental appointment or Open Dental's is now broken", async () => {
    const { slots } = await seed(500);
    await retirePersonas(ctx.db, LIST, settled([11])); // 11 broken; 13 could not be broken; 12 is another patient's
    const s = await slotStatus();
    expect(s[slots[0].id]).toBe("open"); // its Open Dental appointment was broken
    expect(s[slots[2].id]).toBe("open"); // never had one
    expect(s[slots[3].id]).toBe("booked"); // Open Dental's row may still exist
    expect(s[slots[1].id]).toBe("booked"); // someone else's
  });

  it("keeps every local row when Open Dental cannot settle it, and finishes on the next try", async () => {
    const { gone } = await seed(500);
    const down = vi.fn(async () => ({ ok: false as const }));
    await retirePersonas(ctx.db, LIST, down);
    expect(down).toHaveBeenCalledWith(ctx.db, gone.id, [500], expect.any(Array));
    expect(await ctx.db.select().from(patients)).toHaveLength(3);
    expect(await ctx.db.select().from(appointments)).toHaveLength(4);
    expect(await ctx.db.select().from(actionEvents)).toHaveLength(4);

    await retirePersonas(ctx.db, LIST, settled([11, 13]));
    expect(await ctx.db.select().from(patients)).toHaveLength(2);
  });

  it("with no Open Dental trace it never calls Open Dental", async () => {
    await seed(null);
    await ctx.db.update(appointments).set({ odAptNum: null, odPatNum: null });
    const od = settled();
    await retirePersonas(ctx.db, LIST, od);
    expect(od).not.toHaveBeenCalled();
    expect(await ctx.db.select().from(patients)).toHaveLength(2);
  });

  it("is idempotent, and does nothing when no such patient exists", async () => {
    const { sameName, sameDob } = await seed();
    await retirePersonas(ctx.db, LIST, settled([11, 13]));
    await retirePersonas(ctx.db, LIST, settled());
    expect((await ctx.db.select().from(patients)).map((p) => p.id).sort()).toEqual([sameName.id, sameDob.id].sort());
    await retirePersonas(ctx.db, [{ sha256: retiredKey("Nobody At All", "2000-01-01") }], settled());
    expect(await ctx.db.select().from(patients)).toHaveLength(2);
  });

  it("never verifies a retired patient whose row is still waiting for clean-up", async () => {
    await seed(500);
    RETIRED_PERSONAS.push(LIST[0]);
    try {
      const svc = makeClinicService(ctx.db);
      const v = await svc.verifyPatient("call_v", { name: GONE.name, dob: GONE.dob });
      expect(v.result.verified).toBe(false);
      // The same name with another birth date is a different patient and still verifies.
      expect((await svc.verifyPatient("call_v", { name: GONE.name, dob: "1990-01-03" })).result.verified).toBe(true);
    } finally {
      RETIRED_PERSONAS.pop();
    }
  });

  it("runs as part of ensureDemoData with the real list: a patient on it goes, the demo personas stay", async () => {
    const { sameName, sameDob } = await seed();
    await ctx.db.update(appointments).set({ odAptNum: null, odPatNum: null });
    RETIRED_PERSONAS.push(LIST[0]);
    try {
      await ensureDemoData(ctx.db, () => at);
    } finally {
      RETIRED_PERSONAS.pop();
    }
    const rows = await ctx.db.select().from(patients);
    expect(rows.some((r) => r.name === GONE.name && r.dob === GONE.dob)).toBe(false);
    expect(rows.some((r) => r.id === sameName.id)).toBe(true);
    expect(rows.some((r) => r.id === sameDob.id)).toBe(true);
    for (const p of DEMO_PERSONAS) expect(rows.map((r) => r.name)).toContain(p.name);
  });

  it("a failure in the retirement does not stop the top-up, and logs no name", async () => {
    ctx = await createTestDb();
    await ctx.db.insert(providers).values({ name: "Dr. Demo", specialty: "Family Medicine" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let first = true;
    const flaky = new Proxy(ctx.db, {
      get(target, prop, receiver) {
        if (prop === "select" && first) {
          first = false;
          return () => {
            throw new Error(`row ${GONE.name} ${GONE.dob}`);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    await ensureDemoData(flaky, () => at);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(GONE.name);
    expect(await ctx.db.select().from(patients)).toHaveLength(DEMO_PERSONAS.length);
    expect((await ctx.db.select().from(appointmentSlots)).length).toBeGreaterThan(0);
  });
});
