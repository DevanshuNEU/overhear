/* eslint-disable @typescript-eslint/no-explicit-any -- `db` must accept both the postgres-js DB
 * (production) and the PGlite test DB (createTestDb); their drizzle instance/transaction types
 * don't unify, same untyped boundary as clinic/service.ts and qa/queries.ts. */
// ensureDemoData - keeps the shared demo self-serving without any maintenance.
// Called on dashboard load (the step right before anyone places a call), it
// makes sure the test personas exist and that there are enough near-term open
// slots to book into, topping slots up only when they run low (they go stale by
// date and get consumed as people book). Everything here is idempotent and
// throttled so the dashboard's 5-second auto-refresh does not hammer the DB.
import { and, eq, gte, inArray, isNotNull, lt, notExists, or, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { actionEvents, appointmentSlots, appointments, calls, patients, providers, qaScores, scheduleReads } from "@/db/schema";
import { DEMO_PERSONAS } from "./personas";
import { RETIRED_PERSONAS, normalizeName, retiredKey } from "./retired";
import { retireOpenDentalPatient } from "@/clinic/service";
import { inClinicHours, localDate, zonedInstant } from "@/lib/clinic-time";

// Regenerate the rolling window whenever fewer than this many future open slots
// remain, which also covers slots being booked up during a busy demo.
const SLOT_FLOOR = 30;
const WINDOW_DAYS = 14; // generate slots across the next N days
const SLOT_HOURS = [9, 11, 14, 16]; // clinic (Eastern) hour of each daily slot
// Open future slots outside these clinic hours are taken out of service (the old UTC schedule left 4 a.m. Eastern slots).
const THROTTLE_MS = 15 * 60 * 1000;

let lastRun = 0;

// Test-only: reset the module-level throttle so a test can drive two real runs.
export function __resetThrottleForTests(): void {
  lastRun = 0;
}

export async function ensureDemoData(db: DB | any, now: () => Date = () => new Date()): Promise<void> {
  const ts = now().getTime();
  if (ts - lastRun < THROTTLE_MS) return;
  lastRun = ts;

  await purge(db, now());
  // Its own catch: a failure here (Open Dental down, a database error) must not stop the top-up. Fixed text only: an error
  // can quote a row, and the row is the thing being removed.
  try {
    await retirePersonas(db);
  } catch {
    console.warn("demo: could not retire a withdrawn persona; will try again");
  }
  await ensurePersonas(db);
  await ensureSlots(db, now);
}

// The demo clinic keeps each tool call (with the name and date of birth a caller said) for a day, no longer.
// `calls` and `qa_scores` are unused tables kept only for a future migration, so anything left in them is old data.
const EVENT_TTL_MS = 24 * 60 * 60 * 1000;

/** Deletes request-log rows older than a day, clears the call id on bookings older than a day, and empties the unused tables. Runs on every top-up and on its own timer (src/instrumentation.ts). */
export async function purge(db: DB | any, nowDate: Date): Promise<void> {
  await db.delete(actionEvents).where(lt(actionEvents.ts, new Date(nowDate.getTime() - EVENT_TTL_MS)));
  // The schedule reads of the demo's calls go with the request log, on the same clock.
  await db.delete(scheduleReads).where(lt(scheduleReads.readAt, new Date(nowDate.getTime() - EVENT_TTL_MS)));
  // A booking keeps the call id that made it only while that call can still change it. After a day the link to the call is cut.
  await db.update(appointments).set({ odCallId: null }).where(and(lt(appointments.createdAt, new Date(nowDate.getTime() - EVENT_TTL_MS)), isNotNull(appointments.odCallId)));
  await db.delete(calls);
  await db.delete(qaScores);
}

// A slot an appointment row points at (a cancelled one reopens its slot) cannot be deleted: the foreign key refuses.
const unreferenced = (db: DB | any) =>
  notExists(db.select({ id: appointments.id }).from(appointments).where(eq(appointments.slotId, appointmentSlots.id)));

type RetireOd = typeof retireOpenDentalPatient;

/**
 * Removes every patient in RETIRED_PERSONAS (matched by exact name and birth date, so no one else), in foreign-key order:
 * their calls' request-log rows and schedule reads, their bookings, then the patient.
 *
 * The demo may have written this patient to Open Dental's public test database (a patient row and tagged appointments), and the
 * local row holds the only pointers to them. So Open Dental goes first: the tagged appointments are broken and the patient is
 * renamed to a placeholder (retirePatient in src/clinic/opendental-writer.ts). Only when Open Dental has settled it are the
 * local rows deleted. If it cannot be reached, or no writer keys are set, every local row stays and the next setup tries
 * again. verify_patient refuses a retired name meanwhile (src/clinic/service.ts). A booking's slot reopens only when it had
 * no Open Dental appointment, or that appointment is now broken or gone, so the next caller is never told "slot taken".
 * Idempotent. Logs nothing.
 */
export async function retirePersonas(db: DB | any, list: { sha256: string }[] = RETIRED_PERSONAS, retireOd: RetireOd = retireOpenDentalPatient): Promise<void> {
  const retired = new Set(list.map((r) => r.sha256));
  const all: { id: string; name: string; dob: string; odPatNum: number | null }[] = await db
    .select({ id: patients.id, name: patients.name, dob: patients.dob, odPatNum: patients.odPatNum })
    .from(patients);
  for (const gone of all.filter((p) => retired.has(retiredKey(p.name, p.dob)))) {
    const appts: { slotId: string; status: string; odAptNum: number | null; odTag: string | null; odPatNum: number | null }[] = await db
      .select({ slotId: appointments.slotId, status: appointments.status, odAptNum: appointments.odAptNum, odTag: appointments.odTag, odPatNum: appointments.odPatNum })
      .from(appointments)
      .where(eq(appointments.patientId, gone.id));
    const odPatNums = [...new Set([gone.odPatNum, ...appts.map((a) => a.odPatNum)].filter((n): n is number => n !== null))];
    const odApts = appts.filter((a) => a.status === "booked" && a.odAptNum !== null).map((a) => ({ aptNum: a.odAptNum as number, odTag: a.odTag, odPatNum: a.odPatNum }));
    let freedApts = new Set<number>();
    if (odPatNums.length > 0 || odApts.length > 0) {
      const settled = await retireOd(db, gone.id, odPatNums, odApts);
      if (!settled.ok) continue; // keep every local row, try again next setup
      freedApts = new Set(settled.freed);
    }
    await db.transaction(async (tx: any) => {
      // Calls that verified as this patient (the result carries the id), or that said this exact name and birth date.
      const name = normalizeName(gone.name);
      const said = and(
        sql`lower(btrim(regexp_replace(${actionEvents.args}->>'name', '\\s+', ' ', 'g'))) = ${name}`,
        sql`btrim(${actionEvents.args}->>'dob') = ${gone.dob.trim()}`,
      );
      const events = await tx
        .select({ callId: actionEvents.callId })
        .from(actionEvents)
        .where(or(sql`${actionEvents.result}->>'patientId' = ${gone.id}`, said));
      const callIds = [...new Set<string>(events.map((e: { callId: string }) => e.callId))];
      if (callIds.length > 0) {
        await tx.delete(scheduleReads).where(inArray(scheduleReads.callId, callIds));
        await tx.delete(actionEvents).where(inArray(actionEvents.callId, callIds));
      }
      // Delete first and reopen from the rows actually removed, so a booking that commits meanwhile is not missed. A cancelled
      // row's slot may belong to someone else's live booking now, so it stays as it is.
      const removed = await tx.delete(appointments).where(eq(appointments.patientId, gone.id)).returning({ slotId: appointments.slotId, status: appointments.status, odAptNum: appointments.odAptNum });
      const reopen = removed
        .filter((a: { status: string; odAptNum: number | null }) => a.status === "booked" && (a.odAptNum === null || freedApts.has(a.odAptNum)))
        .map((a: { slotId: string }) => a.slotId);
      if (reopen.length > 0) await tx.update(appointmentSlots).set({ status: "open" }).where(inArray(appointmentSlots.id, reopen));
      await tx.delete(patients).where(eq(patients.id, gone.id));
    });
  }
}

async function ensurePersonas(db: DB | any): Promise<void> {
  for (const persona of DEMO_PERSONAS) {
    const [existing] = await db
      .select({ id: patients.id })
      .from(patients)
      .where(and(eq(patients.name, persona.name), eq(patients.dob, persona.dob)))
      .limit(1);
    if (!existing) {
      await db.insert(patients).values({ name: persona.name, dob: persona.dob });
    }
  }
}

async function ensureSlots(db: DB | any, now: () => Date): Promise<void> {
  const nowDate = now();

  // Slots hang off providers; the historical seed creates them. If the DB has
  // none yet there is nothing to attach slots to, so leave it to the seed.
  const provs = await db.select({ id: providers.id }).from(providers);
  if (provs.length === 0) return;

  // Take past-dated open slots out of service every run. Only open ones: a booked
  // slot in the past is real history and keeps its appointment. This runs before
  // the floor check so stale slots are always cleared, even when future slots are
  // plentiful.
  await db.delete(appointmentSlots).where(and(eq(appointmentSlots.status, "open"), lt(appointmentSlots.startsAt, nowDate), unreferenced(db)));

  // Same for open future slots at clinic hours nobody works (a 4 a.m. Eastern slot made at a UTC hour). Never booked ones.
  const openFutureAll = await db
    .select({ id: appointmentSlots.id, startsAt: appointmentSlots.startsAt })
    .from(appointmentSlots)
    .where(and(eq(appointmentSlots.status, "open"), gte(appointmentSlots.startsAt, nowDate)));
  const offHours = openFutureAll.filter((s: any) => !inClinicHours(new Date(s.startsAt)));
  if (offHours.length > 0) {
    await db.delete(appointmentSlots).where(
      and(eq(appointmentSlots.status, "open"), inArray(appointmentSlots.id, offHours.map((s: any) => s.id)), unreferenced(db)),
    );
  }
  if (openFutureAll.length - offHours.length >= SLOT_FLOOR) return;

  // Skip any (provider, time) already on the books so a top-up never duplicates
  // a slot that is still in the future.
  const existing = await db
    .select({ providerId: appointmentSlots.providerId, startsAt: appointmentSlots.startsAt })
    .from(appointmentSlots)
    .where(gte(appointmentSlots.startsAt, nowDate));
  const existingKeys = new Set(
    existing.map((s: any) => `${s.providerId}@${new Date(s.startsAt).toISOString()}`),
  );

  const values: { providerId: string; startsAt: Date; status: "open" }[] = [];
  // Days are clinic days: start from today's date in New York and step the calendar, so a late-evening call (already
  // tomorrow in UTC) does not skip a day.
  const [y, m, d] = localDate(nowDate).split("-").map(Number);
  for (let day = 1; day <= WINDOW_DAYS; day++) {
    const date = new Date(Date.UTC(y, m - 1, d + day));
    for (const hour of SLOT_HOURS) {
      const startsAt = zonedInstant(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), hour);
      for (const p of provs as { id: string }[]) {
        const key = `${p.id}@${startsAt.toISOString()}`;
        if (existingKeys.has(key)) continue;
        values.push({ providerId: p.id, startsAt, status: "open" });
      }
    }
  }
  if (values.length > 0) await db.insert(appointmentSlots).values(values);
}
