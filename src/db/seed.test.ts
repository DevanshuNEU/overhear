import { describe, it, expect, afterEach } from "vitest";
import { createTestDb } from "@/db/testing";
import { providers, appointmentSlots, patients } from "@/db/schema";
import { seed } from "./seed";
import { toLocalIso } from "@/lib/clinic-time";

let ctx: Awaited<ReturnType<typeof createTestDb>>;
afterEach(() => ctx?.close());

describe("seed", () => {
  it("seeds the clinic data the demo agent needs: providers, open slots and patients", async () => {
    ctx = await createTestDb();
    await seed(ctx.db);

    expect((await ctx.db.select().from(providers)).length).toBeGreaterThanOrEqual(3);
    const slots = await ctx.db.select().from(appointmentSlots);
    expect(slots.length).toBeGreaterThan(0);
    expect(slots.every((s) => s.status === "open")).toBe(true);
    expect((await ctx.db.select().from(patients)).length).toBeGreaterThan(0);
  });

  it("maps every demo doctor onto an operatory and provider that exist in Open Dental's test database", async () => {
    ctx = await createTestDb();
    await seed(ctx.db);

    const rows = await ctx.db.select().from(providers);
    const byName = Object.fromEntries(rows.map((p) => [p.name, [p.odProvNum, p.odOp]]));
    // Op 1 is DOC1's, Op 2 is DOC2's, Op 3 is "Doctor Overflow". No two demo doctors share an operatory.
    expect(byName).toEqual({ "Dr. Amara Osei": [1, 1], "Dr. Priya Nair": [3, 2], "Dr. Miguel Torres": [1, 3] });
  });

  it("puts every slot inside Eastern business hours, DST-correct", async () => {
    ctx = await createTestDb();
    await seed(ctx.db);

    const slots = await ctx.db.select().from(appointmentSlots);
    for (const s of slots) {
      const h = Number(toLocalIso(new Date(s.startsAt)).slice(11, 13));
      expect(h).toBeGreaterThanOrEqual(8);
      expect(h).toBeLessThan(17);
    }
  });
});
