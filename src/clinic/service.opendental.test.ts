// @vitest-environment node
// The Open Dental writer and the clinic service routed to it, on an in-memory fake. Nothing here touches the network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { createTestDb } from "@/db/testing";
import { appointmentSlots, appointments, odWriteAttempts, patients, providers } from "@/db/schema";
import { zonedInstant } from "@/lib/clinic-time";
import { clinicBackendSettings } from "@/lib/env";
import { resetGatesForTests } from "@/schedule/opendental/client";
import { appointmentRow } from "@/schedule/opendental/fake";
import { writeOpenDentalKeys } from "@/schedule/opendental/keys";
import { createWritableFakeOpenDental, type WritableFakeOpenDental } from "./opendental-fake";
import { createOpenDentalWriter, patientTag, toOdWall } from "./opendental-writer";
import { makeClinicService } from "./service";
import { odKeysPresent, resolveOdKeys } from "./od-keys";

const KEYS = { developerKey: "DEVKEY-secret-123", customerKey: "CUSTKEY-secret-456" };
const TAG = /^overhear-demo:[0-9a-f]{6}$/;
const OP = 3;
const PROV = 7;

let ctx: Awaited<ReturnType<typeof createTestDb>> | undefined;
let fake: WritableFakeOpenDental;

beforeEach(() => {
  resetGatesForTests();
  fake = createWritableFakeOpenDental({ developerKey: KEYS.developerKey, customerKey: KEYS.customerKey });
});
afterEach(() => {
  vi.restoreAllMocks();
  const open = ctx;
  ctx = undefined;
  return open?.close();
});

/** The database of the current test. */
const db = () => ctx!.db;

// 10:00 Eastern on 2026-12-14 is 07:00 Pacific.
const at = (hour: number, day = 14) => zonedInstant(2026, 12, day, hour);

async function setup(opts: { dailyCap?: number; callLimit?: number; deadlineMs?: number; timeoutMs?: number; odPatNum?: number | null; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>; minGapMs?: number | undefined } = {}) {
  ctx = await createTestDb();
  const [prov] = await db().insert(providers).values({ name: "Dr. Lee", specialty: "Family", odProvNum: PROV, odOp: OP }).returning();
  const slots = await db().insert(appointmentSlots).values([10, 13, 15].map((h) => ({ providerId: prov.id, startsAt: at(h) }))).returning();
  const [pat] = await db().insert(patients).values({ name: "Jordan Ellis", dob: "1985-03-14", odPatNum: opts.odPatNum ?? null }).returning();
  const writer = createOpenDentalWriter({
    db: db(), keys: KEYS, fetch: opts.fetch ?? fake.fetch, sleep: opts.sleep ?? (async () => {}),
    minGapMs: "minGapMs" in opts ? opts.minGapMs : 0,
    dailyCap: opts.dailyCap, callLimit: opts.callLimit, deadlineMs: opts.deadlineMs, timeoutMs: opts.timeoutMs,
  });
  const svc = makeClinicService(db(), undefined, { backend: "opendental", writer });
  await svc.verifyPatient("c1", { name: "Jordan Ellis", dob: "1985-03-14" });
  const slotRow = async (id: string) => (await db().select().from(appointmentSlots).where(eq(appointmentSlots.id, id)))[0];
  return { prov, slots, pat, writer, svc, slotRow };
}

const postsTo = (path: string) => fake.writes.filter((w) => w.method === "POST" && w.path === path);

describe("Open Dental writer: booking", () => {
  it("books, returns the AptNum as the appointmentId, and writes a tagged row in Pacific wall time", async () => {
    const { svc, slots, pat, slotRow } = await setup();
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });

    expect(result.ok).toBe(true);
    expect(result.appointmentId).toBe("1000");
    expect(result).toEqual({ ok: true, appointmentId: "1000" }); // no PatNum in the tool result
    const [post] = postsTo("/appointments");
    expect(post.body).toMatchObject({ PatNum: 500, AptDateTime: "2026-12-14 07:00:00", Op: OP, ProvNum: PROV });
    expect(String(post.body.Note)).toMatch(TAG);
    expect(post.authorization).toBe(`ODFHIR ${KEYS.developerKey}/${KEYS.customerKey}`);
    expect(String(postsTo("/patients")[0].body.ChartNumber)).toMatch(TAG);
    expect(postsTo("/patients")[0].body).not.toHaveProperty("Note");
    expect(post.body.Pattern).toBe("//XXXXXXXX//");
    expect((await slotRow(slots[0].id)).status).toBe("booked");
    const [appt] = await db().select().from(appointments);
    expect(appt.odAptNum).toBe(1000);
    const [p] = await db().select().from(patients);
    expect(p.odPatNum).toBe(500);
  });

  it("refuses with slot_taken when a stranger's active row overlaps, and writes nothing", async () => {
    const { svc, slots, pat } = await setup();
    fake.addStranger(appointmentRow(40, { Op: OP, Note: "someone else", AptDateTime: "2026-12-14 07:30:00 -08:00" }));
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });

    expect(result).toMatchObject({ ok: false, error: "slot_taken" });
    expect(result.message).toMatch(/another time/);
    expect(postsTo("/appointments")).toHaveLength(0);
  });

  it("tags patients in ChartNumber, which holds at most 20 characters, and the fake keeps all of it", async () => {
    const { svc, slots, pat } = await setup();
    await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    const tag = String(postsTo("/patients")[0].body.ChartNumber);
    expect(tag).toMatch(TAG);
    expect(tag.length).toBeLessThanOrEqual(20);
    expect(fake.patient(500)?.ChartNumber).toBe(tag);
  });

  it("uses a stranger's length from its Pattern: a 30 minute row ending at our start is clear, a 40 minute one is not", async () => {
    const { svc, slots, pat } = await setup();
    // A refused time stays claimed locally, so open it again between tries.
    const reopen = () => db().update(appointmentSlots).set({ status: "open" }).where(eq(appointmentSlots.id, slots[0].id));
    fake.addStranger(appointmentRow(43, { Op: OP, Pattern: "//XXXX//", AptDateTime: "2026-12-14 06:30:00 -08:00" })); // 40 min, ends 07:10
    expect((await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id })).result).toMatchObject({ ok: false, error: "slot_taken" });
    await reopen();
    fake.addStranger(appointmentRow(43, { Op: OP, Pattern: "//XXXX/", AptDateTime: "2026-12-14 06:30:00 -08:00" })); // 35 min, ends 07:05
    expect((await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id })).result).toMatchObject({ ok: false, error: "slot_taken" });
    await reopen();
    fake.addStranger(appointmentRow(43, { Op: OP, Pattern: "//XXXX", AptDateTime: "2026-12-14 06:30:00 -08:00" })); // 30 min, ends 07:00
    expect((await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id })).result.ok).toBe(true);
  });

  it("a stranger's row with no readable length is a clash", async () => {
    const { svc, slots, pat } = await setup();
    fake.addStranger(appointmentRow(44, { Op: OP, Pattern: "", AptDateTime: "2026-12-14 05:00:00 -08:00" }));
    expect((await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id })).result).toMatchObject({ ok: false, error: "slot_taken" });
  });

  it("a stranger's row that starts after our hour ends is clear", async () => {
    const { svc, slots, pat } = await setup();
    fake.addStranger(appointmentRow(45, { Op: OP, Pattern: "/XX/", AptDateTime: "2026-12-14 08:00:00 -08:00" }));
    expect((await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id })).result.ok).toBe(true);
  });

  it("reads the day once and waits for nothing: no spacing sleeps on a booking", async () => {
    const sleeps: number[] = [];
    const { svc, slots, pat } = await setup({ odPatNum: 77, sleep: async (ms) => void sleeps.push(ms), minGapMs: undefined });
    fake.addPatient({ PatNum: 77, ChartNumber: patientTag(pat.id) });
    await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    expect(sleeps).toEqual([]);
    const dayReads = fake.requests.filter((r) => r.url.includes("/appointments?"));
    // One listing of one day. The empty day ends at the first page.
    expect(dayReads).toHaveLength(1);
    expect(new Set(dayReads.map((r) => new URL(r.url).searchParams.get("dateStart")))).toEqual(new Set(["2026-12-14"]));
  });

  it("does not retry a read that Open Dental throttles: one request, then schedule_unavailable and the slot is released", async () => {
    const sleeps: number[] = [];
    const { svc, slots, pat, slotRow } = await setup({ odPatNum: 77, sleep: async (ms) => void sleeps.push(ms) });
    fake.addPatient({ PatNum: 77, ChartNumber: patientTag(pat.id) });
    fake.scriptRead({ status: 429, body: "slow down" });
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    expect(result).toMatchObject({ ok: false, error: "schedule_unavailable" });
    expect(sleeps).toEqual([]);
    expect(fake.requests.filter((r) => r.url.includes("/appointments?"))).toHaveLength(1);
    expect((await slotRow(slots[0].id)).status).toBe("open");
  });

  it("does not change the pace of a monitoring reader on the same key", async () => {
    const { createOpenDentalReader } = await import("@/schedule/opendental/client");
    const sleeps: number[] = [];
    const reader = createOpenDentalReader({ keys: KEYS, fetch: fake.fetch, sleep: async (ms) => void sleeps.push(ms) });
    await setup({ odPatNum: 77 });
    await reader.listDay("2026-12-14");
    await reader.listDay("2026-12-14");
    // The reader keeps its own 5 s gate: its second request waits.
    expect(sleeps.some((ms) => ms > 0 && ms <= 5000)).toBe(true);
  });

  it("does not count a broken row or a row on another operatory as a clash", async () => {
    const { svc, slots, pat } = await setup();
    fake.addStranger(appointmentRow(41, { Op: OP, AptStatus: "Broken", AptDateTime: "2026-12-14 07:00:00 -08:00" }));
    fake.addStranger(appointmentRow(42, { Op: OP + 1, AptDateTime: "2026-12-14 07:00:00 -08:00" }));
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    expect(result.ok).toBe(true);
  });

  it("refuses a second booking on the same slot, from our own earlier row", async () => {
    const { svc, slots, pat } = await setup();
    await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    expect(result.ok).toBe(false);
    expect(postsTo("/appointments")).toHaveLength(1);
  });

  it("re-creates a patient that the shared database no longer has (404) and stores the new PatNum", async () => {
    const { svc, slots, pat } = await setup({ odPatNum: 999 });
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });

    expect(result.ok).toBe(true);
    expect(fake.reads).toContain("/patients/999");
    expect(postsTo("/patients")).toHaveLength(1);
    expect(String(postsTo("/patients")[0].body.ChartNumber)).toMatch(TAG);
    const [p] = await db().select().from(patients);
    expect(p.odPatNum).toBe(500);
  });

  it("re-creates the patient when the stored PatNum now belongs to someone else's untagged record", async () => {
    const { svc, slots, pat } = await setup({ odPatNum: 77 });
    fake.addPatient({ PatNum: 77, LName: "Stranger", FName: "Pat", Note: "" });
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    expect(result.ok).toBe(true);
    expect(postsTo("/appointments")[0].body.PatNum).toBe(500);
  });

  it("only a 404 saying exactly 'Patient not found.' means the patient is gone", async () => {
    const other: typeof fetch = async (input, init) =>
      String(input).includes("/patients/") ? new Response('"No such route."', { status: 404 }) : fake.fetch(input, init);
    const { svc, slots, pat } = await setup({ odPatNum: 77, fetch: other });
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    expect(result).toMatchObject({ ok: false, error: "schedule_unavailable" });
    expect(postsTo("/patients")).toHaveLength(0);
  });

  it("reuses a stored PatNum that is ours, with no patient write", async () => {
    const { svc, slots, pat } = await setup({ odPatNum: 77 });
    fake.addPatient({ PatNum: 77, LName: "Ellis", FName: "Jordan", ChartNumber: patientTag(pat.id) });
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    expect(result.ok).toBe(true);
    expect(postsTo("/patients")).toHaveLength(0);
  });

  it("fills in the mapping by name for a demo doctor seeded before the columns existed", async () => {
    const { svc, prov, slots, pat } = await setup();
    await db().update(providers).set({ name: "Dr. Amara Osei", odProvNum: null, odOp: null }).where(eq(providers.id, prov.id));
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    expect(result.ok).toBe(true);
    expect(postsTo("/appointments")[0].body).toMatchObject({ Op: 1, ProvNum: 1 });
  });

  it("refuses a provider with no Open Dental mapping and frees the slot", async () => {
    const { svc, slots, pat, slotRow } = await setup();
    await db().update(providers).set({ odOp: null });
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    expect(result).toMatchObject({ ok: false, error: "schedule_unavailable" });
    expect((await slotRow(slots[0].id)).status).toBe("open");
    expect(fake.writes).toHaveLength(0);
  });
});

describe("Eastern to Pacific", () => {
  it("converts by instant, so each zone's own daylight saving applies", () => {
    // Winter: 3 hours apart.
    expect(toOdWall(new Date("2026-12-14T15:00:00Z"))).toBe("2026-12-14 07:00:00"); // 10:00 EST
    // Summer: still 3 hours apart.
    expect(toOdWall(new Date("2027-07-01T13:00:00Z"))).toBe("2027-07-01 06:00:00"); // 09:00 EDT
    // 2027-03-14: Eastern springs forward at 07:00Z, Pacific at 10:00Z. 09:00 EDT is 06:00 PDT after both.
    expect(toOdWall(new Date("2027-03-14T13:00:00Z"))).toBe("2027-03-14 06:00:00");
    // Between the two changes Eastern is on EDT and Pacific still on PST: 4 hours apart. 03:00 EDT is 23:00 PST.
    expect(toOdWall(new Date("2027-03-14T07:00:00Z"))).toBe("2027-03-13 23:00:00");
    // Day before: both on standard time.
    expect(toOdWall(new Date("2027-03-13T14:00:00Z"))).toBe("2027-03-13 06:00:00"); // 09:00 EST
    // 2027-11-07: Eastern falls back at 06:00Z, Pacific at 09:00Z. 09:00 EST is 06:00 PST after both.
    expect(toOdWall(new Date("2027-11-07T14:00:00Z"))).toBe("2027-11-07 06:00:00");
    // Between the two changes Eastern is on EST and Pacific still on PDT: 2 hours apart. 03:00 EST is 01:00 PDT.
    expect(toOdWall(new Date("2027-11-07T08:00:00Z"))).toBe("2027-11-07 01:00:00");
    // Day before: both on daylight time.
    expect(toOdWall(new Date("2027-11-06T13:00:00Z"))).toBe("2027-11-06 06:00:00"); // 09:00 EDT
  });

  it("sends the converted time for a slot on 2027-03-14", async () => {
    const { svc, prov, pat } = await setup();
    const [slot] = await db().insert(appointmentSlots).values({ providerId: prov.id, startsAt: zonedInstant(2027, 3, 14, 9) }).returning();
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slot.id });
    expect(result.ok).toBe(true);
    expect(postsTo("/appointments")[0].body.AptDateTime).toBe("2027-03-14 06:00:00");
  });

  it("sends the converted time for a slot on 2027-11-07", async () => {
    const { svc, prov, pat } = await setup();
    const [slot] = await db().insert(appointmentSlots).values({ providerId: prov.id, startsAt: zonedInstant(2027, 11, 7, 9) }).returning();
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slot.id });
    expect(result.ok).toBe(true);
    expect(postsTo("/appointments")[0].body.AptDateTime).toBe("2027-11-07 06:00:00");
  });
});

describe("an uncertain write is never retried", () => {
  it("a drop after the row landed: finds our tag by listing the day and does not write twice", async () => {
    const { svc, slots, pat } = await setup({ odPatNum: 77 });
    fake.addPatient({ PatNum: 77, ChartNumber: patientTag(pat.id) });
    fake.scriptWrite({ applyThen: "drop" });
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });

    expect(result).toMatchObject({ ok: true, appointmentId: "1000" });
    expect(postsTo("/appointments")).toHaveLength(1);
    expect((await db().select().from(appointments))[0].odAptNum).toBe(1000);
  });

  it("a real timeout after the row landed: same, no second write", async () => {
    const { svc, slots, pat } = await setup({ odPatNum: 77, timeoutMs: 40 });
    fake.addPatient({ PatNum: 77, ChartNumber: patientTag(pat.id) });
    fake.scriptWrite({ applyThen: "hang" });
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });

    expect(result).toMatchObject({ ok: true, appointmentId: "1000" });
    expect(postsTo("/appointments")).toHaveLength(1);
  });

  it("a 5xx after the row landed is also found by its tag", async () => {
    const { svc, slots, pat } = await setup({ odPatNum: 77 });
    fake.addPatient({ PatNum: 77, ChartNumber: patientTag(pat.id) });
    fake.scriptWrite({ applyThen: 503 });
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    expect(result).toMatchObject({ ok: true, appointmentId: "1000" });
    expect(postsTo("/appointments")).toHaveLength(1);
  });

  it("a drop before the row landed: no row on the day, so the slot is released and nothing is sent again", async () => {
    const { svc, slots, pat, slotRow } = await setup({ odPatNum: 77 });
    fake.addPatient({ PatNum: 77, ChartNumber: patientTag(pat.id) });
    fake.scriptWrite("network");
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });

    expect(result).toMatchObject({ ok: false, error: "schedule_unavailable" });
    expect(postsTo("/appointments")).toHaveLength(1);
    expect(fake.appointment(1000)).toBeUndefined();
    expect((await slotRow(slots[0].id)).status).toBe("open");
  });

  it("when the lookup itself fails the slot stays claimed, because a row may exist", async () => {
    const { svc, slots, pat, slotRow } = await setup({ odPatNum: 77 });
    fake.addPatient({ PatNum: 77, ChartNumber: patientTag(pat.id) });
    fake.scriptWrite({ applyThen: "drop", after: () => fake.scriptRead("network", "network", "network") });
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });

    expect(result).toMatchObject({ ok: false, error: "schedule_unavailable" });
    expect(postsTo("/appointments")).toHaveLength(1);
    expect((await slotRow(slots[0].id)).status).toBe("booked");
    expect(await db().select().from(appointments)).toHaveLength(0);
  });
});

describe("a refused write gives schedule_unavailable and releases the slot", () => {
  it.each([[429], [400], [503], [401]])("status %i", async (status) => {
    const { svc, slots, pat, slotRow } = await setup({ odPatNum: 77 });
    fake.addPatient({ PatNum: 77, ChartNumber: patientTag(pat.id) });
    fake.scriptWrite({ status });
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });

    expect(result).toMatchObject({ ok: false, error: "schedule_unavailable" });
    expect(result.message).toMatch(/nothing was changed/);
    expect(postsTo("/appointments")).toHaveLength(1);
    expect((await slotRow(slots[0].id)).status).toBe("open");
    expect(await db().select().from(appointments)).toHaveLength(0);
  });

  it("a day that cannot be read blocks the booking", async () => {
    const { svc, slots, pat, slotRow } = await setup({ odPatNum: 77 });
    fake.addPatient({ PatNum: 77, ChartNumber: patientTag(pat.id) });
    fake.scriptRead({ status: 429, body: "slow down" }, { status: 429, body: "slow down" }, { status: 429, body: "slow down" });
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    expect(result).toMatchObject({ ok: false, error: "schedule_unavailable" });
    expect(postsTo("/appointments")).toHaveLength(0);
    expect((await slotRow(slots[0].id)).status).toBe("open");
  });
});

describe("write attempts, the daily cap and the per-call limit", () => {
  const attempts = () => db().select().from(odWriteAttempts);

  it("takes one attempt before each write: patient create, book, reschedule and cancel", async () => {
    const { svc, slots, pat } = await setup({ callLimit: 10 });
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    expect((await attempts()).map((a) => a.kind).sort()).toEqual(["book", "patient"]);
    await svc.rescheduleAppointment("c1", { appointmentId: result.appointmentId!, newSlotId: slots[1].id });
    await svc.cancelAppointment("c1", { appointmentId: result.appointmentId! });
    expect((await attempts()).map((a) => a.kind).sort()).toEqual(["book", "cancel", "patient", "reschedule"]);
    expect((await attempts()).every((a) => a.callId === "c1")).toBe(true);
  });

  it("stops at the daily cap with an error the agent can say, and sends no write over it", async () => {
    const { svc, slots, pat, slotRow } = await setup({ dailyCap: 2, callLimit: 10 });
    expect((await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id })).result.ok).toBe(true); // patient + book
    const before = fake.writes.length;
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[1].id });

    expect(result).toMatchObject({ ok: false, error: "daily_cap_reached" });
    expect(result.message).toMatch(/limit of bookings for today/);
    expect(fake.writes).toHaveLength(before);
    expect((await slotRow(slots[1].id)).status).toBe("open");
    expect(await attempts()).toHaveLength(2);
  });

  it("applies the cap to a cancel and to a reschedule too", async () => {
    const { svc, slots, pat } = await setup({ dailyCap: 2, callLimit: 10 });
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    const before = fake.writes.length;
    expect((await svc.cancelAppointment("c1", { appointmentId: result.appointmentId! })).result).toMatchObject({ error: "daily_cap_reached" });
    expect((await svc.rescheduleAppointment("c1", { appointmentId: result.appointmentId!, newSlotId: slots[1].id })).result).toMatchObject({ error: "daily_cap_reached" });
    expect(fake.writes).toHaveLength(before);
  });

  it("counts an attempt that was refused by Open Dental", async () => {
    const { svc, slots, pat } = await setup({ odPatNum: 77 });
    fake.addPatient({ PatNum: 77, ChartNumber: patientTag(pat.id) });
    fake.scriptWrite({ status: 429 });
    await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    expect(await attempts()).toHaveLength(1);
  });

  it("holds under concurrency: at most the cap's worth of writes get through", async () => {
    const { svc, slots, pat } = await setup({ odPatNum: 77, dailyCap: 2 });
    fake.addPatient({ PatNum: 77, ChartNumber: patientTag(pat.id) });
    const results = await Promise.all(slots.map((s) => svc.bookAppointment("c1", { patientId: pat.id, slotId: s.id })));
    expect(results.filter((r) => r.result.ok)).toHaveLength(2);
    expect(results.filter((r) => r.result.error === "daily_cap_reached")).toHaveLength(1);
    expect(postsTo("/appointments")).toHaveLength(2);
    expect(await attempts()).toHaveLength(2);
  });

  it("allows 3 writes per call and refuses the 4th, keyed by the Retell call id", async () => {
    const { svc, slots, pat } = await setup();
    const a = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id }); // patient + book
    expect(a.result.ok).toBe(true);
    expect((await svc.cancelAppointment("c1", { appointmentId: a.result.appointmentId! })).result.ok).toBe(true); // 3rd
    const before = fake.writes.length;
    const d = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[1].id }); // 4th
    expect(d.result).toMatchObject({ ok: false, error: "call_limit_reached" });
    expect(d.result.message).toMatch(/call back/);
    expect(fake.writes).toHaveLength(before);
    // Another call is not held back by it.
    await svc.verifyPatient("c2", { name: "Jordan Ellis", dob: "1985-03-14" });
    expect((await svc.bookAppointment("c2", { patientId: pat.id, slotId: slots[1].id })).result.ok).toBe(true);
  });

  it("reads the cap and the backend from the env, defaulting to 25 and local", () => {
    expect(clinicBackendSettings({})).toEqual({ backend: "local", dailyCap: 25 });
    expect(clinicBackendSettings({ CLINIC_BACKEND: "opendental", OD_DEMO_DAILY_CAP: "3" })).toEqual({ backend: "opendental", dailyCap: 3 });
    expect(clinicBackendSettings({ CLINIC_BACKEND: "", OD_DEMO_DAILY_CAP: "" })).toEqual({ backend: "local", dailyCap: 25 });
    expect(() => clinicBackendSettings({ CLINIC_BACKEND: "opendentall" })).toThrow();
  });
});

describe("cancel and reschedule", () => {
  async function booked() {
    const s = await setup();
    const { result } = await s.svc.bookAppointment("c1", { patientId: s.pat.id, slotId: s.slots[0].id });
    return { ...s, aptNum: result.appointmentId! };
  }

  it("cancel is a PUT Break on a row we made, and frees the local slot", async () => {
    const { svc, aptNum, slots, slotRow } = await booked();
    const { result } = await svc.cancelAppointment("c1", { appointmentId: aptNum });

    expect(result).toEqual({ ok: true, appointmentId: aptNum });
    expect(fake.writes.filter((w) => w.method === "PUT").map((w) => w.path)).toEqual(["/appointments/1000/Break"]);
    const brk = fake.writes.find((w) => w.path.endsWith("/Break"))!;
    expect(brk.body).toEqual({ sendToUnscheduledList: "false" });
    expect(fake.appointment(1000)?.AptStatus).toBe("Broken");
    expect((await slotRow(slots[0].id)).status).toBe("open");
    expect((await db().select().from(appointments))[0].status).toBe("cancelled");
  });

  it("cancel after a lost answer reads the row back and does not send the Break twice", async () => {
    const { svc, aptNum } = await booked();
    fake.scriptWrite({ applyThen: "drop" });
    const { result } = await svc.cancelAppointment("c1", { appointmentId: aptNum });
    expect(result.ok).toBe(true);
    expect(fake.writes.filter((w) => w.path.endsWith("/Break"))).toHaveLength(1);
  });

  it("cancel refused by Open Dental leaves the local booking alone", async () => {
    const { svc, aptNum, slots, slotRow } = await booked();
    fake.scriptWrite({ status: 429 });
    const { result } = await svc.cancelAppointment("c1", { appointmentId: aptNum });
    expect(result).toMatchObject({ ok: false, error: "schedule_unavailable" });
    expect((await slotRow(slots[0].id)).status).toBe("booked");
  });

  it("reschedule is a PUT of the same AptNum with the new Pacific time", async () => {
    const { svc, aptNum, slots, slotRow } = await booked();
    const { result } = await svc.rescheduleAppointment("c1", { appointmentId: aptNum, newSlotId: slots[1].id });

    expect(result).toEqual({ ok: true, appointmentId: aptNum });
    const put = fake.writes.filter((w) => w.method === "PUT");
    expect(put.map((w) => w.path)).toEqual(["/appointments/1000"]);
    expect(put[0].body).toMatchObject({ AptDateTime: "2026-12-14 10:00:00", Op: OP, ProvNum: PROV });
    expect(String(fake.appointment(1000)?.AptDateTime)).toMatch(/^2026-12-14 10:00:00 /);
    expect((await slotRow(slots[0].id)).status).toBe("open");
    expect((await slotRow(slots[1].id)).status).toBe("booked");
    expect((await db().select().from(appointments))[0].slotId).toBe(slots[1].id);
  });

  it("reschedule into a time a stranger holds gives slot_taken and sends no PUT", async () => {
    const { svc, aptNum, slots } = await booked();
    fake.addStranger(appointmentRow(50, { Op: OP, AptDateTime: "2026-12-14 10:00:00 -08:00" }));
    const { result } = await svc.rescheduleAppointment("c1", { appointmentId: aptNum, newSlotId: slots[1].id });
    expect(result).toMatchObject({ ok: false, error: "slot_taken" });
    expect(fake.writes.filter((w) => w.method === "PUT")).toHaveLength(0);
  });

  it("reschedule after a lost answer reads the row back and sends one PUT", async () => {
    const { svc, aptNum, slots } = await booked();
    fake.scriptWrite({ applyThen: "drop" });
    const { result } = await svc.rescheduleAppointment("c1", { appointmentId: aptNum, newSlotId: slots[1].id });
    expect(result.ok).toBe(true);
    expect(fake.writes.filter((w) => w.method === "PUT")).toHaveLength(1);
  });

  it("refuses an appointmentId that is not an AptNum", async () => {
    const { svc } = await booked();
    const { result } = await svc.cancelAppointment("c1", { appointmentId: "not-a-number" });
    expect(result).toEqual({ ok: false, error: "invalid_id" });
  });

  it("the call that booked can cancel its own booking, and another call verified as the same patient cannot", async () => {
    const { svc, aptNum } = await booked();
    await svc.verifyPatient("c3", { name: "Jordan Ellis", dob: "1985-03-14" });
    expect((await svc.cancelAppointment("c3", { appointmentId: aptNum })).result).toEqual({ ok: false });
    expect((await svc.rescheduleAppointment("c3", { appointmentId: aptNum, newSlotId: (await db().select().from(appointmentSlots))[1].id })).result).toEqual({ ok: false });
    expect(fake.writes.filter((w) => w.method === "PUT")).toHaveLength(0);
    expect((await svc.cancelAppointment("c1", { appointmentId: aptNum })).result).toEqual({ ok: true, appointmentId: aptNum });
  });

  it("answers the same not-found to a booking of another persona on another call, so appointment numbers cannot be probed", async () => {
    const { svc, aptNum } = await booked();
    await db().insert(patients).values({ name: "Morgan Reyes", dob: "1990-07-22" });
    await svc.verifyPatient("c2", { name: "Morgan Reyes", dob: "1990-07-22" });
    const other = (await svc.cancelAppointment("c2", { appointmentId: aptNum })).result;
    await svc.verifyPatient("c3", { name: "Jordan Ellis", dob: "1985-03-14" });
    const samePersona = (await svc.cancelAppointment("c3", { appointmentId: aptNum })).result;
    const none = (await svc.cancelAppointment("c2", { appointmentId: "99999" })).result;
    expect(other).toEqual({ ok: false });
    expect(samePersona).toEqual(other);
    expect(none).toEqual(other);
    expect(fake.writes.filter((w) => w.method === "PUT")).toHaveLength(0);
  });

  it("refuses to change another patient's booking", async () => {
    const { svc, aptNum } = await booked();
    const [other] = await db().insert(patients).values({ name: "Morgan Reyes", dob: "1990-07-22" }).returning();
    expect(other.id).toBeTruthy();
    await svc.verifyPatient("c2", { name: "Morgan Reyes", dob: "1990-07-22" });
    const { result } = await svc.cancelAppointment("c2", { appointmentId: aptNum });
    expect(result).toEqual({ ok: false });
    expect(fake.writes.filter((w) => w.method === "PUT")).toHaveLength(0);
  });
});

describe("only rows we created", () => {
  const OURS = "overhear-demo:abcdef";
  // Local data that points at an Open Dental row with a given tag and patient, as a reset that reused an AptNum could leave it.
  async function pointedAt(row: { note: string; patNum?: number; status?: string }, stored: { tag: string | null; patNum: number | null } = { tag: OURS, patNum: 77 }) {
    const s = await setup({ odPatNum: 77 });
    fake.addPatient({ PatNum: 77, ChartNumber: patientTag(s.pat.id) });
    fake.addStranger(appointmentRow(60, { PatNum: row.patNum ?? 77, AptStatus: row.status ?? "Scheduled", Note: row.note, Op: OP, AptDateTime: "2026-12-14 07:00:00 -08:00" }));
    await db().update(appointmentSlots).set({ status: "booked" }).where(eq(appointmentSlots.id, s.slots[0].id));
    await db().insert(appointments).values({ slotId: s.slots[0].id, patientId: s.pat.id, odAptNum: 60, odTag: stored.tag, odPatNum: stored.patNum, odCallId: "c1" });
    return s;
  }
  const puts = () => fake.writes.filter((w) => w.method === "PUT");

  it("refuses to cancel a row with no tag, with no PUT", async () => {
    const { svc } = await pointedAt({ note: "front desk entry" });
    const { result } = await svc.cancelAppointment("c1", { appointmentId: "60" });
    expect(result).toMatchObject({ ok: false, error: "not_ours" });
    expect(puts()).toHaveLength(0);
    expect(fake.appointment(60)?.AptStatus).toBe("Scheduled");
  });

  it("refuses a reused AptNum that carries a different tag, even with our prefix and the right patient", async () => {
    const { svc } = await pointedAt({ note: "overhear-demo:ffffff" });
    const { result } = await svc.cancelAppointment("c1", { appointmentId: "60" });
    expect(result).toMatchObject({ ok: false, error: "not_ours" });
    expect(puts()).toHaveLength(0);
  });

  it("refuses to reschedule an untagged row, with no PUT, and releases the new slot", async () => {
    const { svc, slots, slotRow } = await pointedAt({ note: "front desk entry" });
    const { result } = await svc.rescheduleAppointment("c1", { appointmentId: "60", newSlotId: slots[1].id });
    expect(result).toMatchObject({ ok: false, error: "not_ours" });
    expect(puts()).toHaveLength(0);
    expect((await slotRow(slots[1].id)).status).toBe("open");
  });

  it("refuses a row with the right tag that belongs to a different patient on Open Dental", async () => {
    const { svc } = await pointedAt({ note: OURS, patNum: 78 });
    const { result } = await svc.cancelAppointment("c1", { appointmentId: "60" });
    expect(result).toMatchObject({ ok: false, error: "not_ours" });
    expect(puts()).toHaveLength(0);
  });

  it("refuses a local row that stored no tag or PatNum", async () => {
    const { svc } = await pointedAt({ note: OURS }, { tag: null, patNum: null });
    expect((await svc.cancelAppointment("c1", { appointmentId: "60" })).result).toMatchObject({ error: "not_ours" });
    expect(puts()).toHaveLength(0);
  });

  it("cancels a row with exactly the tag and PatNum we stored", async () => {
    const { svc } = await pointedAt({ note: OURS });
    expect((await svc.cancelAppointment("c1", { appointmentId: "60" })).result.ok).toBe(true);
  });

  it("checks the PatNum stored on the appointment, not the patient's current one", async () => {
    const { svc, pat } = await pointedAt({ note: OURS });
    await db().update(patients).set({ odPatNum: 999 }).where(eq(patients.id, pat.id));
    expect((await svc.cancelAppointment("c1", { appointmentId: "60" })).result.ok).toBe(true);
  });

  it("stores the exact tag and the PatNum on the appointment it books", async () => {
    const { svc, slots, pat } = await setup();
    await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    const [appt] = await db().select().from(appointments);
    expect(appt.odTag).toBe(String(postsTo("/appointments")[0].body.Note));
    expect(appt.odPatNum).toBe(500);
  });

  it("re-creates a patient whose record has our prefix but another tag", async () => {
    const { svc, slots, pat } = await setup({ odPatNum: 77 });
    fake.addPatient({ PatNum: 77, ChartNumber: "overhear-demo:ffffff" });
    expect((await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id })).result.ok).toBe(true);
    expect(postsTo("/patients")).toHaveLength(1);
  });

  it("allows one live booking per AptNum", async () => {
    const { slots, pat } = await setup();
    const row = { slotId: slots[0].id, patientId: pat.id, odAptNum: 61 };
    await db().insert(appointments).values(row);
    await expect(db().insert(appointments).values(row)).rejects.toThrow();
    await db().update(appointments).set({ status: "cancelled" });
    await db().insert(appointments).values(row);
  });
});

describe("the local backend is unchanged", () => {
  it("with backend local the service books in Postgres only and never calls Open Dental", async () => {
    ctx = await createTestDb();
    const [prov] = await db().insert(providers).values({ name: "Dr. Lee", specialty: "Family" }).returning();
    const [slot] = await db().insert(appointmentSlots).values({ providerId: prov.id, startsAt: at(10) }).returning();
    const [pat] = await db().insert(patients).values({ name: "Jordan Ellis", dob: "1985-03-14" }).returning();
    const trap = vi.fn(fake.fetch);
    const writer = createOpenDentalWriter({ db: db(), keys: KEYS, fetch: trap, sleep: async () => {}, minGapMs: 0 });
    const svc = makeClinicService(db(), undefined, { backend: "local", writer });
    await svc.verifyPatient("c1", { name: "Jordan Ellis", dob: "1985-03-14" });

    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slot.id });
    expect(result.ok).toBe(true);
    expect(result.appointmentId).toMatch(/^[0-9a-f-]{36}$/);
    const { result: cancelled } = await svc.cancelAppointment("c1", { appointmentId: result.appointmentId! });
    expect(cancelled).toEqual({ ok: true });
    expect(trap).not.toHaveBeenCalled();
    expect((await db().select().from(appointments))[0].odAptNum).toBeNull();
  });

  it("defaults to local when CLINIC_BACKEND is unset", () => {
    expect(clinicBackendSettings({}).backend).toBe("local");
  });
});

describe("the key stays out of everything", () => {
  it("is in no result, no log line and no error, even when fetch throws an error that quotes it", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const leaky: typeof fetch = async (_url, init) => {
      throw new Error(`connect failed with ${JSON.stringify(init?.headers)} ${String(init?.body)}`);
    };
    const { svc, slots, pat } = await setup({ fetch: leaky });
    const book = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    const cancel = await svc.cancelAppointment("c1", { appointmentId: "1000" });

    expect(book.result).toMatchObject({ ok: false, error: "schedule_unavailable" });
    const everything = JSON.stringify([book, cancel, spies.map((s) => s.mock.calls), await db().select().from(patients)]);
    expect(everything).not.toContain(KEYS.developerKey);
    expect(everything).not.toContain(KEYS.customerKey);
    expect(spies.every((s) => s.mock.calls.length === 0)).toBe(true);
  });

  it("also holds when Open Dental answers with a body that echoes the header", async () => {
    const echo: typeof fetch = async (_url, init) => new Response(JSON.stringify(init?.headers), { status: 500 });
    const { svc, slots, pat } = await setup({ fetch: echo });
    const book = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    expect(JSON.stringify(book)).not.toContain(KEYS.developerKey);
  });

  it("refuses unusable keys at construction without printing them", () => {
    expect(() => createOpenDentalWriter({ db: {}, keys: { developerKey: "bad key", customerKey: "x" } })).toThrow(/not usable/);
    try {
      createOpenDentalWriter({ db: {}, keys: { developerKey: "bad key", customerKey: "x" } });
    } catch (e) {
      expect(String((e as Error).message)).not.toContain("bad key");
    }
  });
});

describe("a missing key file", () => {
  it("is schedule_unavailable to the caller", async () => {
    ctx = await createTestDb();
    const [prov] = await db().insert(providers).values({ name: "Dr. Lee", specialty: "Family", odProvNum: PROV, odOp: OP }).returning();
    const [slot] = await db().insert(appointmentSlots).values({ providerId: prov.id, startsAt: at(10) }).returning();
    const [pat] = await db().insert(patients).values({ name: "Jordan Ellis", dob: "1985-03-14" }).returning();
    // A developer machine may have real keys in the env. This test is about having none, so unset them and put them back.
    const saved = { home: process.env.OVERHEAR_HOME, dev: process.env.OD_DEVELOPER_KEY, cust: process.env.OD_CUSTOMER_KEY };
    process.env.OVERHEAR_HOME = "/nonexistent-overhear-home-for-test";
    delete process.env.OD_DEVELOPER_KEY;
    delete process.env.OD_CUSTOMER_KEY;
    try {
      const svc = makeClinicService(db(), undefined, { backend: "opendental" });
      await svc.verifyPatient("c1", { name: "Jordan Ellis", dob: "1985-03-14" });
      const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slot.id });
      expect(result).toMatchObject({ ok: false, error: "schedule_unavailable" });
    } finally {
      for (const [name, value] of [["OVERHEAR_HOME", saved.home], ["OD_DEVELOPER_KEY", saved.dev], ["OD_CUSTOMER_KEY", saved.cust]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

describe("no test reaches the network", () => {
  it("the global fetch throws, so nothing here can call Open Dental by accident", () => {
    expect(() => fetch("https://api.opendental.com/api/v1/appointments")).toThrow(/Unexpected network call/);
  });

  it("a writer made with no fetch of its own cannot reach Open Dental either", async () => {
    ctx = await createTestDb();
    const [prov] = await db().insert(providers).values({ name: "Dr. Lee", specialty: "Family", odProvNum: PROV, odOp: OP }).returning();
    const [slot] = await db().insert(appointmentSlots).values({ providerId: prov.id, startsAt: at(10) }).returning();
    const [pat] = await db().insert(patients).values({ name: "Jordan Ellis", dob: "1985-03-14" }).returning();
    const writer = createOpenDentalWriter({ db: db(), keys: KEYS, sleep: async () => {}, minGapMs: 0 });
    const result = await writer.bookAppointment("c1", pat.id, slot.id);
    expect(result).toMatchObject({ ok: false, error: "schedule_unavailable" });
  });
});

describe("what the agent is told", () => {
  async function bookedWithPatient() {
    const s = await setup({ callLimit: 10 });
    const { result } = await s.svc.bookAppointment("c1", { patientId: s.pat.id, slotId: s.slots[0].id });
    return { ...s, aptNum: result.appointmentId! };
  }
  const unconfirmedMessage = /could not confirm the change/;

  it("a refused write says nothing was changed", async () => {
    const { svc, slots, pat } = await setup({ odPatNum: 77 });
    fake.addPatient({ PatNum: 77, ChartNumber: patientTag(pat.id) });
    fake.scriptWrite({ status: 429 });
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    expect(result.message).toMatch(/nothing was changed/);
    expect(result.message).not.toMatch(unconfirmedMessage);
  });

  it("a booking whose outcome cannot be read back says it could not be confirmed, not that nothing changed", async () => {
    const { svc, slots, pat } = await setup({ odPatNum: 77 });
    fake.addPatient({ PatNum: 77, ChartNumber: patientTag(pat.id) });
    fake.scriptWrite({ applyThen: "drop", after: () => fake.scriptRead("network") });
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    expect(result).toMatchObject({ ok: false, error: "schedule_unavailable" });
    expect(result.message).toMatch(unconfirmedMessage);
    expect(result.message).not.toMatch(/nothing was changed/);
  });

  it("a cancel whose outcome cannot be read back says it could not be confirmed", async () => {
    const { svc, aptNum } = await bookedWithPatient();
    fake.scriptWrite({ applyThen: "drop", after: () => fake.scriptRead("network") });
    const { result } = await svc.cancelAppointment("c1", { appointmentId: aptNum });
    expect(result.message).toMatch(unconfirmedMessage);
    expect(result.message).not.toMatch(/nothing was changed/);
  });

  it("a reschedule whose outcome cannot be read back says it could not be confirmed, and keeps the new slot", async () => {
    const { svc, aptNum, slots, slotRow } = await bookedWithPatient();
    fake.scriptWrite({ applyThen: "drop", after: () => fake.scriptRead("network") });
    const { result } = await svc.rescheduleAppointment("c1", { appointmentId: aptNum, newSlotId: slots[1].id });
    expect(result.message).toMatch(unconfirmedMessage);
    expect((await slotRow(slots[1].id)).status).toBe("booked");
  });

  it("a cancel that was read back as not done says nothing was changed", async () => {
    const { svc, aptNum } = await bookedWithPatient();
    fake.scriptWrite("network");
    const { result } = await svc.cancelAppointment("c1", { appointmentId: aptNum });
    expect(result.message).toMatch(/nothing was changed/);
  });
});

describe("only a Scheduled appointment is written", () => {
  const puts = () => fake.writes.filter((w) => w.method === "PUT");
  async function ours(status: string) {
    const s = await setup({ odPatNum: 77 });
    fake.addPatient({ PatNum: 77, ChartNumber: patientTag(s.pat.id) });
    fake.addStranger(appointmentRow(60, { PatNum: 77, AptStatus: status, Note: "overhear-demo:abcdef", Op: OP, AptDateTime: "2026-12-14 07:00:00 -08:00" }));
    await db().update(appointmentSlots).set({ status: "booked" }).where(eq(appointmentSlots.id, s.slots[0].id));
    await db().insert(appointments).values({ slotId: s.slots[0].id, patientId: s.pat.id, odAptNum: 60, odTag: "overhear-demo:abcdef", odPatNum: 77, odCallId: "c1" });
    return s;
  }

  it.each(["Complete", "ASAP", "UnschedList", "Planned"])("cancel refuses a %s row with no PUT", async (status) => {
    const { svc } = await ours(status);
    const { result } = await svc.cancelAppointment("c1", { appointmentId: "60" });
    expect(result).toMatchObject({ ok: false, error: "not_changeable" });
    expect(puts()).toHaveLength(0);
  });

  it.each(["Complete", "ASAP"])("reschedule refuses a %s row with no PUT and frees the new slot", async (status) => {
    const { svc, slots, slotRow } = await ours(status);
    const { result } = await svc.rescheduleAppointment("c1", { appointmentId: "60", newSlotId: slots[1].id });
    expect(result).toMatchObject({ ok: false, error: "not_changeable" });
    expect(puts()).toHaveLength(0);
    expect((await slotRow(slots[1].id)).status).toBe("open");
  });

  it("a Broken row is still treated as already cancelled", async () => {
    const { svc, slotRow, slots } = await ours("Broken");
    expect((await svc.cancelAppointment("c1", { appointmentId: "60" })).result.ok).toBe(true);
    expect(puts()).toHaveLength(0);
    expect((await slotRow(slots[0].id)).status).toBe("open");
  });
});

describe("one change at a time per AptNum", () => {
  it("two reschedules of one appointment leave Open Dental and the local rows in agreement", async () => {
    const { svc, slots, pat, slotRow } = await setup({ callLimit: 10 });
    const { result: booked } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    const aptNum = booked.appointmentId!;
    const [a, b] = await Promise.all([
      svc.rescheduleAppointment("c1", { appointmentId: aptNum, newSlotId: slots[1].id }),
      svc.rescheduleAppointment("c1", { appointmentId: aptNum, newSlotId: slots[2].id }),
    ]);

    expect([a.result.ok, b.result.ok].filter(Boolean)).toHaveLength(1);
    const winner = a.result.ok ? slots[1] : slots[2];
    const loser = a.result.ok ? slots[2] : slots[1];
    const walls = { [slots[1].id]: "2026-12-14 10:00:00", [slots[2].id]: "2026-12-14 12:00:00" };
    expect(fake.writes.filter((w) => w.method === "PUT")).toHaveLength(1);
    expect(String(fake.appointment(1000)?.AptDateTime)).toMatch(new RegExp(`^${walls[winner.id]} `));
    const [appt] = await db().select().from(appointments);
    expect(appt.slotId).toBe(winner.id);
    expect((await slotRow(winner.id)).status).toBe("booked");
    expect((await slotRow(loser.id)).status).toBe("open");
    expect((await slotRow(slots[0].id)).status).toBe("open");
  });

  it("a cancel and a reschedule of one appointment do not both land", async () => {
    const { svc, slots, pat, slotRow } = await setup({ callLimit: 10 });
    const { result: booked } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    const aptNum = booked.appointmentId!;
    const [c, r] = await Promise.all([
      svc.cancelAppointment("c1", { appointmentId: aptNum }),
      svc.rescheduleAppointment("c1", { appointmentId: aptNum, newSlotId: slots[1].id }),
    ]);
    const [appt] = await db().select().from(appointments);
    const status = String(fake.appointment(1000)?.AptStatus);
    if (c.result.ok) {
      expect(appt.status).toBe("cancelled");
      expect(status).toBe("Broken");
      expect(r.result.ok).toBe(false);
      expect((await slotRow(slots[1].id)).status).toBe("open");
    } else {
      expect(r.result.ok).toBe(true);
      expect(appt.status).toBe("booked");
      expect(status).toBe("Scheduled");
    }
  });
});

describe("a read-back after an uncertain PUT must match the whole row", () => {
  // The write is "lost" but something else changed the row. Each case makes a different part of the row differ.
  async function lost(change: Record<string, unknown>, act: "reschedule" | "cancel") {
    const s = await setup({ callLimit: 10 });
    const { result } = await s.svc.bookAppointment("c1", { patientId: s.pat.id, slotId: s.slots[0].id });
    const row = fake.appointment(Number(result.appointmentId))!;
    const wallNew = "2026-12-14 10:00:00 -08:00";
    fake.scriptWrite({ applyThen: "drop", after: () => fake.addStranger({ ...row, ...(act === "reschedule" ? { AptDateTime: wallNew } : { AptStatus: "Broken" }), ...change }) });
    const out = act === "reschedule"
      ? await s.svc.rescheduleAppointment("c1", { appointmentId: result.appointmentId!, newSlotId: s.slots[1].id })
      : await s.svc.cancelAppointment("c1", { appointmentId: result.appointmentId! });
    return { ...s, out: out.result };
  }

  it("reschedule: the right time but another operatory is not done", async () => {
    const { out, slotRow, slots } = await lost({ Op: OP + 1 }, "reschedule");
    expect(out.ok).toBe(false);
    expect((await slotRow(slots[1].id)).status).toBe("open");
  });

  it("reschedule: the right time but another provider is not done", async () => {
    expect((await lost({ ProvNum: PROV + 1 }, "reschedule")).out.ok).toBe(false);
  });

  it("reschedule: the right time but another tag is not done", async () => {
    expect((await lost({ Note: "overhear-demo:ffffff" }, "reschedule")).out.ok).toBe(false);
  });

  it("reschedule: the right time but another patient is not done", async () => {
    expect((await lost({ PatNum: 999 }, "reschedule")).out.ok).toBe(false);
  });

  it("reschedule: everything matching is done", async () => {
    expect((await lost({}, "reschedule")).out.ok).toBe(true);
  });

  it("cancel: Broken under another tag or patient is not done", async () => {
    expect((await lost({ Note: "overhear-demo:ffffff" }, "cancel")).out.ok).toBe(false);
    expect((await lost({ PatNum: 999 }, "cancel")).out.ok).toBe(false);
  });

  it("cancel: Broken with everything matching is done", async () => {
    expect((await lost({}, "cancel")).out.ok).toBe(true);
  });
});

describe("clash messages", () => {
  it("says someone else took it when a stranger holds the time, and never that when the row is our own", async () => {
    const { svc, slots, pat } = await setup({ callLimit: 10 });
    fake.addStranger(appointmentRow(40, { Op: OP, Pattern: "//XXXXXXXX//", AptDateTime: "2026-12-14 07:00:00 -08:00" }));
    const stranger = (await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id })).result;
    expect(stranger.message).toMatch(/someone else/);

    // Our own row: book the 13:00 slot, then try to book it again through a second local slot at the same time.
    const first = (await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[1].id })).result;
    expect(first.ok).toBe(true);
    const [dup] = await db().insert(appointmentSlots).values({ providerId: slots[1].providerId, startsAt: slots[1].startsAt }).returning();
    const own = (await svc.bookAppointment("c1", { patientId: pat.id, slotId: dup.id })).result;
    expect(own).toMatchObject({ ok: false, error: "slot_taken" });
    expect(own.message).not.toMatch(/someone else/);
    expect(own.message).toMatch(/already booked/);
  });
});

describe("latency", () => {
  it("a call deadline that passes while the day is being read gives schedule_unavailable and frees the slot", async () => {
    const stall: typeof fetch = (input, init) =>
      String(input).includes("/appointments?")
        ? new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true }))
        : fake.fetch(input, init);
    const { svc, slots, pat, slotRow } = await setup({ odPatNum: 77, fetch: stall, deadlineMs: 40 });
    fake.addPatient({ PatNum: 77, ChartNumber: patientTag(pat.id) });
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    expect(result).toMatchObject({ ok: false, error: "schedule_unavailable" });
    expect(postsTo("/appointments")).toHaveLength(0);
    expect((await slotRow(slots[0].id)).status).toBe("open");
  });

  it("a call deadline that passes after the write left is an uncertain write: found by its tag, not sent twice", async () => {
    const { svc, slots, pat } = await setup({ odPatNum: 77, deadlineMs: 60 });
    fake.addPatient({ PatNum: 77, ChartNumber: patientTag(pat.id) });
    fake.scriptWrite({ applyThen: "hang" });
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    expect(result).toMatchObject({ ok: true, appointmentId: "1000" });
    expect(postsTo("/appointments")).toHaveLength(1);
  });
});

describe("the lookup after an uncertain write", () => {
  it("does not adopt a row that has our tag but another PatNum", async () => {
    const lost: typeof fetch = async (input, init) => {
      if (init?.method === "POST" && String(input).endsWith("/appointments")) {
        const body = JSON.parse(String(init.body)) as { Note: string };
        fake.addStranger(appointmentRow(99, { Note: body.Note, PatNum: 999, Op: OP, AptDateTime: "2026-12-14 07:00:00 -08:00" }));
        throw new TypeError("fetch failed");
      }
      return fake.fetch(input, init);
    };
    const { svc, slots, pat, slotRow } = await setup({ odPatNum: 77, fetch: lost });
    fake.addPatient({ PatNum: 77, ChartNumber: patientTag(pat.id) });
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    expect(result).toMatchObject({ ok: false, error: "schedule_unavailable" });
    expect((await slotRow(slots[0].id)).status).toBe("open");
    expect(await db().select().from(appointments)).toHaveLength(0);
  });
});

describe("Pacific offset", () => {
  it("does not trust a day that holds a time with another offset", async () => {
    const { svc, slots, pat, slotRow } = await setup();
    fake.addStranger(appointmentRow(46, { Op: OP + 1, AptDateTime: "2026-12-14 20:30:00 +05:30" }));
    const { result } = await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    expect(result).toMatchObject({ ok: false, error: "schedule_unavailable" });
    expect(postsTo("/appointments")).toHaveLength(0);
    expect((await slotRow(slots[0].id)).status).toBe("open");
  });
});

describe("appointment ids", () => {
  it("accepts a safe integer as the appointmentId", async () => {
    const { svc, slots, pat } = await setup();
    await svc.bookAppointment("c1", { patientId: pat.id, slotId: slots[0].id });
    const { result } = await svc.cancelAppointment("c1", { appointmentId: 1000 as unknown as string });
    expect(result).toEqual({ ok: true, appointmentId: "1000" });
  });

  it("refuses an AptNum of 10 digits, a float and an unsafe integer", async () => {
    const { svc } = await setup();
    for (const bad of ["1234567890", 1.5, 2 ** 60, "0", "-3"]) {
      const { result } = await svc.cancelAppointment("c1", { appointmentId: bad as unknown as string });
      expect(result).toEqual({ ok: false, error: "invalid_id" });
    }
    expect((await svc.cancelAppointment("c1", { appointmentId: "123456789" })).result).toEqual({ ok: false });
  });
});

describe("Open Dental keys from the environment", () => {
  it("uses OD_DEVELOPER_KEY and OD_CUSTOMER_KEY when both are set", async () => {
    expect(await resolveOdKeys({ OD_DEVELOPER_KEY: "dev1", OD_CUSTOMER_KEY: "cust1" })).toEqual({ developerKey: "dev1", customerKey: "cust1" });
  });

  it("is an error when only one is set, and does not fall back to the file", async () => {
    await expect(resolveOdKeys({ OD_DEVELOPER_KEY: "dev1" })).rejects.toThrow();
    await expect(resolveOdKeys({ OD_CUSTOMER_KEY: "cust1" })).rejects.toThrow();
    await expect(resolveOdKeys({ OD_DEVELOPER_KEY: "has space", OD_CUSTOMER_KEY: "c" })).rejects.toThrow();
  });

  it("falls back to the keys file when neither is set, and says so as a boolean", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "od-keys-"));
    try {
      expect(await odKeysPresent({ OVERHEAR_HOME: home })).toBe(false);
      expect(await odKeysPresent({ OD_DEVELOPER_KEY: "d", OD_CUSTOMER_KEY: "c" })).toBe(true);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("the health route reports the backend and whether keys are present, never the keys", async () => {
    const saved = { ...process.env };
    process.env.CLINIC_BACKEND = "opendental";
    process.env.OD_DEVELOPER_KEY = "HEALTH-DEV-SECRET";
    process.env.OD_CUSTOMER_KEY = "HEALTH-CUST-SECRET";
    try {
      const { GET } = await import("@/app/api/health/route");
      const body = await (await GET()).text();
      expect(JSON.parse(body)).toEqual({ status: "ok", clinicBackend: "opendental", openDentalKeysPresent: true });
      expect(body).not.toContain("SECRET");
    } finally {
      process.env = saved;
    }
  });

  it("with the Open Dental backend, health says what the writer would do: keys in a file, or a local copy, are not present", async () => {
    const saved = { ...process.env };
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "od-health-"));
    try {
      fs.chmodSync(home, 0o700);
      await writeOpenDentalKeys({ developerKey: "HEALTH-FILE-DEV", customerKey: "HEALTH-FILE-CUST" }, { OVERHEAR_HOME: home });
      delete process.env.OD_DEVELOPER_KEY;
      delete process.env.OD_CUSTOMER_KEY;
      process.env.CLINIC_BACKEND = "opendental";
      process.env.OVERHEAR_HOME = home;
      const { GET } = await import("@/app/api/health/route");
      // A reader would find the file's keys, but the writer reads the env only.
      expect(await odKeysPresent()).toBe(true);
      const body = await (await GET()).text();
      expect(JSON.parse(body)).toEqual({ status: "ok", clinicBackend: "opendental", openDentalKeysPresent: false });
      expect(body).not.toContain("HEALTH-FILE");

      // Env keys on a local copy: the writer refuses there.
      process.env.OD_DEVELOPER_KEY = "HEALTH-DEV";
      process.env.OD_CUSTOMER_KEY = "HEALTH-CUST";
      process.env.OVERHEAR_LOCAL = "1";
      expect(JSON.parse(await (await GET()).text())).toMatchObject({ openDentalKeysPresent: false });
      delete process.env.OVERHEAR_LOCAL;
      expect(JSON.parse(await (await GET()).text())).toMatchObject({ openDentalKeysPresent: true });

      // Another backend keeps the reader's answer.
      delete process.env.OD_DEVELOPER_KEY;
      delete process.env.OD_CUSTOMER_KEY;
      process.env.CLINIC_BACKEND = "local";
      expect(JSON.parse(await (await GET()).text())).toMatchObject({ clinicBackend: "local", openDentalKeysPresent: true });
    } finally {
      process.env = saved;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("the key variables are server-side: no NEXT_PUBLIC_ name, and no client component reads them", () => {
    const root = path.join(__dirname, "..");
    const files: string[] = [];
    const walk = (d: string) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : files.push(path.join(d, e.name))));
    walk(root);
    for (const f of files.filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))) {
      const text = fs.readFileSync(f, "utf8");
      expect(text).not.toMatch(/NEXT_PUBLIC_OD_/);
      if (/^\s*["']use client["']/m.test(text)) expect(text).not.toMatch(/OD_(DEVELOPER|CUSTOMER)_KEY|od-keys/);
    }
  });
});
