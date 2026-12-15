import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { createTestDb } from "@/db/testing";
import { actionEvents, appointmentSlots, appointments, patients, providers, scheduleReads } from "@/db/schema";
import { ensureDemoData, retirePersonas, __resetThrottleForTests } from "./ensure";
import { DEMO_PERSONAS, RETIRED_PERSONAS, retiredKey } from "./personas";

let ctx: Awaited<ReturnType<typeof createTestDb>>;
afterEach(() => ctx?.close());
beforeEach(() => __resetThrottleForTests());

const at = new Date("2026-09-23T12:00:00Z");
// A made-up retired patient, so the test never spells the real one. Same shape as the real list entry.
const GONE = { name: "Pat Retired", dob: "1990-01-02" };
const LIST = [{ sha256: retiredKey(GONE.name, GONE.dob) }];

const scheduleItem = { ref: "1" } as never;

async function seed() {
  ctx = await createTestDb();
  const [prov] = await ctx.db.insert(providers).values({ name: "Dr. Demo", specialty: "Family Medicine" }).returning();
  const slots = await ctx.db
    .insert(appointmentSlots)
    .values([
      { providerId: prov.id, startsAt: new Date("2026-09-25T13:00:00Z"), status: "booked" },
      { providerId: prov.id, startsAt: new Date("2026-09-25T15:00:00Z"), status: "booked" },
    ])
    .returning();
  const [gone, sameName, sameDob] = await ctx.db
    .insert(patients)
    .values([GONE, { name: GONE.name, dob: "1990-01-03" }, { name: "Someone Else", dob: GONE.dob }])
    .returning();
  await ctx.db.insert(appointments).values([
    { slotId: slots[0].id, patientId: gone.id, status: "booked", odAptNum: 11, odCallId: "call_gone" },
    { slotId: slots[1].id, patientId: sameName.id, status: "booked", odAptNum: 12, odCallId: "call_keep" },
  ]);
  await ctx.db.insert(actionEvents).values([
    { callId: "call_gone", tool: "verify_patient", args: { name: "Pat Retirred", dob: GONE.dob }, result: { verified: true, patientId: gone.id }, ok: true },
    { callId: "call_gone", tool: "book_appointment", args: { slotId: slots[0].id }, result: { ok: true }, ok: true },
    { callId: "call_said", tool: "verify_patient", args: { name: " pat retired ", dob: GONE.dob }, result: { verified: false }, ok: true },
    { callId: "call_keep", tool: "verify_patient", args: { name: GONE.name, dob: "1990-01-03" }, result: { verified: true, patientId: sameName.id }, ok: true },
  ]);
  await ctx.db.insert(scheduleReads).values([
    { callId: "call_gone", forSeq: 1, ref: "11", item: scheduleItem },
    { callId: "call_keep", forSeq: 1, ref: "12", item: scheduleItem },
  ]);
  return { slots, gone, sameName, sameDob };
}

describe("retired personas", () => {
  it("the real list holds one digest and no current persona matches it", () => {
    expect(RETIRED_PERSONAS).toHaveLength(1);
    expect(RETIRED_PERSONAS[0].sha256).toMatch(/^[0-9a-f]{64}$/);
    const digests = new Set(RETIRED_PERSONAS.map((r) => r.sha256));
    for (const p of DEMO_PERSONAS) expect(digests.has(retiredKey(p.name, p.dob))).toBe(false);
  });

  it("removes only that exact name and birth date, with its bookings, request-log rows and schedule reads", async () => {
    const { slots, sameName, sameDob } = await seed();
    await retirePersonas(ctx.db, LIST);

    const names = (await ctx.db.select().from(patients)).map((p) => p.id).sort();
    expect(names).toEqual([sameName.id, sameDob.id].sort());
    const appts = await ctx.db.select().from(appointments);
    expect(appts.map((a) => a.odCallId)).toEqual(["call_keep"]);
    const events = (await ctx.db.select().from(actionEvents)).map((e) => e.callId).sort();
    expect(events).toEqual(["call_keep"]);
    expect((await ctx.db.select().from(scheduleReads)).map((r) => r.callId)).toEqual(["call_keep"]);
    // The removed booking's slot reopens; the other patient's stays booked.
    const status = Object.fromEntries((await ctx.db.select().from(appointmentSlots)).map((s) => [s.id, s.status]));
    expect(status[slots[0].id]).toBe("open");
    expect(status[slots[1].id]).toBe("booked");
  });

  it("is idempotent, and does nothing when no such patient exists", async () => {
    const { sameName, sameDob } = await seed();
    await retirePersonas(ctx.db, LIST);
    await retirePersonas(ctx.db, LIST);
    expect((await ctx.db.select().from(patients)).map((p) => p.id).sort()).toEqual([sameName.id, sameDob.id].sort());
    await retirePersonas(ctx.db, [{ sha256: retiredKey("Nobody At All", "2000-01-01") }]);
    expect(await ctx.db.select().from(patients)).toHaveLength(2);
  });

  it("runs as part of ensureDemoData with the real list: a patient on it goes, the demo personas stay", async () => {
    const { sameName, sameDob } = await seed();
    // Stand in a made-up entry for the real digest, so the test never spells the real name.
    RETIRED_PERSONAS.push(LIST[0]);
    try {
      await ensureDemoData(ctx.db, () => at);
    } finally {
      RETIRED_PERSONAS.pop();
    }
    const rows = await ctx.db.select().from(patients);
    const names = rows.map((p) => p.name);
    expect(rows.some((r) => r.name === GONE.name && r.dob === GONE.dob)).toBe(false);
    expect(rows.some((r) => r.id === sameName.id)).toBe(true);
    expect(rows.some((r) => r.id === sameDob.id)).toBe(true);
    for (const p of DEMO_PERSONAS) expect(names).toContain(p.name);
  });
});
