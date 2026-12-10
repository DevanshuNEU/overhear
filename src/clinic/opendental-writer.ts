/* eslint-disable @typescript-eslint/no-explicit-any -- `db` is the postgres-js DB in production and a PGlite DB in
 * tests; their drizzle types don't unify. Same untyped boundary as clinic/service.ts. */
// The demo clinic's writer for Open Dental. This is the ONLY file allowed to POST or PUT to Open Dental.
//
// What it does: books, cancels and reschedules demo appointments as real rows in Open Dental's shared test database, so
// the product can read the real schedule afterwards. Every row it makes carries the Note `overhear-demo:<6 hex>`, and it
// touches no row that does not.
//
// Rules it keeps:
// - Fixed base URL (the reader's), the reader's auth header shape, a 15 s timeout, no redirects. Its own reads are
//   spaced by its own gate (0 ms by default, backoff on 429), separate from the 5 s gate that monitoring readers keep.
// - It never logs, and no result or error holds a key, a request body or a response body. Results carry fixed text.
// - Booking claims the local slot first, then reads that day once and refuses (`slot_taken`) if ANY active row on the
//   operatory overlaps, ours or a stranger's. A stranger's length comes from its Pattern; a row with no readable length
//   counts as a clash.
// - Patients are tagged in ChartNumber (the test database drops a Note sent with a new patient). The tag is 20
//   characters, the most ChartNumber holds.
// - Open Dental's wall time is US Pacific. The demo clinic speaks US Eastern. Times are converted by instant, so each
//   zone's own daylight saving rules apply (they switch at different instants, three hours apart).
//
// An UNCERTAIN write is never retried. A write is uncertain when the request left but we got no usable answer: a
// timeout, a dropped connection, or a 5xx (the server may have committed before failing). Then we do not send it again.
// We read instead:
//   book:       list the day and look for our exact tag. Found: the booking happened, adopt that AptNum. Not found:
//               release the local slot and report schedule_unavailable. The list itself failing: we cannot tell, so we
//               KEEP the local slot claimed (a row may exist) and report schedule_unavailable.
//   cancel:     read the row by number. Broken: it happened. Anything else: it did not, and we report unavailable.
//   reschedule: read the row by number. Start equals the new time: it happened. Anything else: it did not.
// A 400, 401, 403 or 429 means Open Dental refused or never ran the request, so there is nothing to look up.
// Residual risk: a write still in flight at the server could land after our lookup. Its tagged row then blocks that time
// for the next booking (the overlap check sees it), and the slot is cleaned up by hand. That is accepted for a demo.
import { and, count, eq, gte, isNotNull } from "drizzle-orm";
import { demoOdMapping } from "@/demo/providers";
import { appointmentSlots, appointments, patients, providers } from "@/db/schema";
import { localDate, toLocalIso, zonedInstant } from "@/lib/clinic-time";
import { OPEN_DENTAL_BASE, createOpenDentalReader, type Sleep } from "@/schedule/opendental/client";
import { isOpenDentalKeyShaped, type OpenDentalKeys } from "@/schedule/opendental/keys";
import type { FoundRead, ScheduleRead } from "@/schedule/types";

/** Every row we make starts its Note with this. */
export const DEMO_TAG_PREFIX = "overhear-demo:";
/** Open Dental's wall clock (the test database runs on US Pacific). */
export const OD_WALL_TZ = "America/Los_Angeles";
export const DEFAULT_DAILY_CAP = 25;
/** How long one demo appointment holds its operatory. */
export const SLOT_MINUTES = 60;
/** Pattern is one character per 5 minutes ("/" with the provider, "X" without). This is 60 minutes: "//XXXXXXXX//". */
export const SLOT_PATTERN = `//${"X".repeat(SLOT_MINUTES / 5 - 4)}//`;

const TIMEOUT_MS = 15_000;
const APT_NUM = /^[1-9]\d{0,9}$/;
const WALL = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;

export type WriterError = "slot_taken" | "schedule_unavailable" | "daily_cap_reached" | "not_found" | "not_ours";
export type WriterResult =
  | { ok: true; appointmentId: string; patNum: number }
  | { ok: false; error?: WriterError; message?: string };
export type CancelResult = { ok: true; appointmentId: string } | { ok: false; error?: WriterError | "not_owner"; message?: string };

const SAY: Record<WriterError, string> = {
  slot_taken: "That time was just taken by someone else. Offer the caller another time.",
  schedule_unavailable: "The clinic schedule is not reachable right now, so nothing was changed. Tell the caller and offer to try again.",
  daily_cap_reached: "The demo has reached its limit of bookings for today. Tell the caller it cannot book more today and to try again tomorrow.",
  not_found: "That appointment is no longer on the schedule.",
  not_ours: "That appointment was not made by this demo, so it cannot be changed here.",
};
const refuse = (error: WriterError): { ok: false; error: WriterError; message: string } => ({ ok: false, error, message: SAY[error] });

export type WriterOptions = {
  db: any;
  keys: OpenDentalKeys;
  /** The network. Tests pass a fake; the base URL stays fixed either way. */
  fetch?: typeof fetch;
  now?: () => Date;
  sleep?: Sleep;
  /** Spacing between the writer's own reads (default 0: the test key showed no throttling). */
  minGapMs?: number;
  /** First wait after a 429 on a read; it doubles, and Retry-After wins when longer (default 1000). */
  backoffBaseMs?: number;
  timeoutMs?: number;
  dailyCap?: number;
};

/** "2027-03-14 06:00:00": the instant as Open Dental's wall clock reads it. */
export function toOdWall(instant: Date): string {
  return toLocalIso(instant, OD_WALL_TZ).slice(0, 19).replace("T", " ");
}

const wallMinutes = (wall: string): number | null => {
  const m = WALL.exec(wall);
  return m === null ? null : Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 60_000;
};

type Sent = { dropped: boolean; status: number; text: string };

export function createOpenDentalWriter(options: WriterOptions) {
  const { db } = options;
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const dailyCap = options.dailyCap ?? DEFAULT_DAILY_CAP;
  if (!isOpenDentalKeyShaped(options.keys?.developerKey) || !isOpenDentalKeyShaped(options.keys?.customerKey)) {
    throw new Error("The Open Dental keys are not usable.");
  }
  // Held in this closure only, never a property of anything we return.
  const authorization = `ODFHIR ${options.keys.developerKey}/${options.keys.customerKey}`;
  const reader = createOpenDentalReader({
    keys: options.keys, fetch: doFetch, now: () => now().getTime(), sleep: options.sleep, minGapMs: options.minGapMs ?? 0, backoffBaseMs: options.backoffBaseMs ?? 1000,
    gateName: "clinic-writer", timeoutMs,
  });

  /** One request, with the timeout. Never throws, and drops every error text (it could name the host or a header). */
  async function send(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<Sent> {
    try {
      const res = await doFetch(`${OPEN_DENTAL_BASE}${path}`, {
        method,
        headers: { Authorization: authorization, Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      return { dropped: false, status: res.status, text: await res.text() };
    } catch {
      return { dropped: true, status: 0, text: "" };
    }
  }

  const parse = (text: string): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  };
  const isRow = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const okStatus = (s: Sent) => !s.dropped && s.status >= 200 && s.status < 300;
  /** Request left, no usable answer: a drop, a timeout or a 5xx. The write may or may not have happened. */
  const uncertain = (s: Sent) => s.dropped || s.status >= 500;

  const newTag = () => `${DEMO_TAG_PREFIX}${[...crypto.getRandomValues(new Uint8Array(3))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  const isOurs = (note: unknown) => typeof note === "string" && note.startsWith(DEMO_TAG_PREFIX);
  // Exactly what Open Dental says when a PatNum does not exist.
  const PATIENT_MISSING = "Patient not found.";

  async function releaseSlot(slotId: string) {
    await db.update(appointmentSlots).set({ status: "open" }).where(eq(appointmentSlots.id, slotId));
  }

  async function overCap(): Promise<boolean> {
    const at = now();
    const [y, m, d] = localDate(at).split("-").map(Number);
    const dayStart = zonedInstant(y, m, d, 0);
    const [row] = await db.select({ n: count() }).from(appointments)
      .where(and(isNotNull(appointments.odAptNum), gte(appointments.createdAt, dayStart)));
    return Number(row?.n ?? 0) >= dailyCap;
  }

  /** The patient's PatNum on Open Dental, re-creating the patient when it is gone or is not ours. */
  async function ensurePatient(persona: { id: string; name: string; dob: string; odPatNum: number | null }): Promise<{ ok: true; patNum: number } | { ok: false }> {
    if (persona.odPatNum !== null && persona.odPatNum !== undefined) {
      const got = await send("GET", `/patients/${persona.odPatNum}`);
      if (got.dropped) return { ok: false };
      if (okStatus(got)) {
        const row = parse(got.text);
        // A reset can hand the same PatNum to someone else's patient. Only a tagged record is ours to book against.
        if (isRow(row) && row.PatNum === persona.odPatNum && isOurs(row.ChartNumber)) return { ok: true, patNum: persona.odPatNum };
        if (!isRow(row)) return { ok: false };
      } else if (!(got.status === 404 && parse(got.text) === PATIENT_MISSING)) {
        return { ok: false };
      }
      // Missing, or not ours any more: fall through and make a new one.
    }
    const parts = persona.name.trim().split(/\s+/);
    const lName = parts.length > 1 ? parts[parts.length - 1] : parts[0];
    const fName = parts.length > 1 ? parts.slice(0, -1).join(" ") : "Demo";
    // Never retried: if this create is uncertain a stray tagged patient may exist. It is harmless and the next booking
    // makes a fresh one.
    const made = await send("POST", "/patients", { LName: lName, FName: fName, Birthdate: persona.dob, ChartNumber: newTag() });
    if (!okStatus(made)) return { ok: false };
    const row = parse(made.text);
    if (!isRow(row) || !Number.isInteger(row.PatNum)) return { ok: false };
    const patNum = row.PatNum as number;
    await db.update(patients).set({ odPatNum: patNum }).where(eq(patients.id, persona.id));
    return { ok: true, patNum };
  }

  /** Does any active row on this operatory overlap [wall, wall + SLOT_MINUTES)? `ignore` is a row of ours being moved. */
  async function dayStatus(wall: string, op: number, ignore?: string): Promise<"free" | "taken" | "unavailable"> {
    const listing = await reader.listDay(wall.slice(0, 10));
    if (listing.outcome !== "listed") return "unavailable";
    const start = wallMinutes(wall)!;
    const end = start + SLOT_MINUTES;
    for (const read of listing.reads) {
      // A row we cannot read could be sitting on the slot: we cannot say the slot is free.
      if (read.outcome !== "found") return "unavailable";
      if (read.recordId === ignore) continue;
      if (read.active === false || (read.op !== null && read.op !== op)) continue;
      const theirs = read.startLocal === null ? null : wallMinutes(read.startLocal);
      // An unknown start or length cannot be shown clear of our slot, so it counts as a clash.
      if (theirs === null || read.lengthMinutes === null) return "taken";
      if (theirs < end && theirs + read.lengthMinutes > start) return "taken";
    }
    return "free";
  }

  async function findByTag(wall: string, tag: string): Promise<FoundRead | "none" | "unknown"> {
    const listing = await reader.listDay(wall.slice(0, 10));
    if (listing.outcome !== "listed") return "unknown";
    const hit = listing.reads.find((r): r is FoundRead => r.outcome === "found" && r.note === tag);
    if (hit) return hit;
    // A row we could not read might be ours.
    return listing.reads.some((r) => r.outcome !== "found") ? "unknown" : "none";
  }

  async function slotWithProvider(slotId: string) {
    const [row] = await db.select({
      startsAt: appointmentSlots.startsAt, odProvNum: providers.odProvNum, odOp: providers.odOp, name: providers.name,
    }).from(appointmentSlots).innerJoin(providers, eq(appointmentSlots.providerId, providers.id)).where(eq(appointmentSlots.id, slotId));
    if (!row) return undefined;
    // A database seeded before the mapping existed has nulls for the demo doctors: fill them in by name.
    const fallback = row.odProvNum === null || row.odOp === null ? demoOdMapping(row.name) : undefined;
    return { startsAt: row.startsAt as Date, odProvNum: row.odProvNum ?? fallback?.odProvNum ?? null, odOp: row.odOp ?? fallback?.odOp ?? null };
  }

  async function adopt(slotId: string, patientId: string, aptNum: number) {
    await db.insert(appointments).values({ slotId, patientId, odAptNum: aptNum });
  }

  return {
    ensurePatient,

    async bookAppointment(patientId: string, slotId: string): Promise<WriterResult> {
      if (await overCap()) return refuse("daily_cap_reached");
      // Claim the slot locally first, so two callers in this app cannot both get it.
      const [claimed] = await db.update(appointmentSlots).set({ status: "booked" })
        .where(and(eq(appointmentSlots.id, slotId), eq(appointmentSlots.status, "open"))).returning();
      if (!claimed) return { ok: false };
      let keepClaim = false;
      try {
        const slot = await slotWithProvider(slotId);
        if (!slot || slot.odProvNum === null || slot.odOp === null) {
          await releaseSlot(slotId);
          return refuse("schedule_unavailable");
        }
        const wall = toOdWall(new Date(slot.startsAt));
        const [persona] = await db.select().from(patients).where(eq(patients.id, patientId));
        if (!persona) {
          await releaseSlot(slotId);
          return { ok: false };
        }
        const patient = await ensurePatient(persona);
        if (!patient.ok) {
          await releaseSlot(slotId);
          return refuse("schedule_unavailable");
        }
        const taken = await dayStatus(wall, slot.odOp);
        if (taken === "unavailable") {
          await releaseSlot(slotId);
          return refuse("schedule_unavailable");
        }
        if (taken === "taken") {
          // Open Dental has someone there. The local slot stays booked so the agent stops offering it.
          return refuse("slot_taken");
        }
        const tag = newTag();
        const sent = await send("POST", "/appointments", {
          PatNum: patient.patNum, AptDateTime: wall, Op: slot.odOp, ProvNum: slot.odProvNum, Pattern: SLOT_PATTERN, Note: tag,
        });
        let aptNum: number | null = null;
        if (okStatus(sent)) {
          const row = parse(sent.text);
          if (isRow(row) && Number.isInteger(row.AptNum)) aptNum = row.AptNum as number;
        }
        if (aptNum === null) {
          // A 2xx we could not read, a drop, a timeout or a 5xx: do not send again. Look for our tag instead.
          if (!sent.dropped && !uncertain(sent) && !okStatus(sent)) {
            await releaseSlot(slotId);
            return refuse("schedule_unavailable");
          }
          const found = await findByTag(wall, tag);
          if (found === "none") {
            await releaseSlot(slotId);
            return refuse("schedule_unavailable");
          }
          if (found === "unknown") {
            keepClaim = true;
            return refuse("schedule_unavailable");
          }
          aptNum = Number(found.recordId);
        }
        await adopt(slotId, patientId, aptNum);
        return { ok: true, appointmentId: String(aptNum), patNum: patient.patNum };
      } catch {
        if (!keepClaim) await releaseSlot(slotId).catch(() => undefined);
        return refuse("schedule_unavailable");
      }
    },

    async cancelAppointment(aptNum: string, verifiedPatientId: string): Promise<CancelResult> {
      if (!APT_NUM.test(aptNum)) return { ok: false };
      try {
        const local = await ownRow(aptNum);
        if (!local || local.status !== "booked") return { ok: false };
        if (local.patientId.toLowerCase() !== verifiedPatientId) return { ok: false, error: "not_owner" };
        const checked = await checkOurRow(aptNum, local.odPatNum);
        if (checked.kind === "failed") return checked.result;
        if (checked.kind === "broken") {
          await markCancelled(local);
          return { ok: true, appointmentId: aptNum };
        }
        const sent = await send("PUT", `/appointments/${aptNum}/Break`, { sendToUnscheduledList: "false" });
        let done = okStatus(sent);
        if (!done && uncertain(sent)) {
          const after = await reader.readById(aptNum);
          done = after.outcome === "found" && after.status === "Broken";
        }
        if (!done) return refuse("schedule_unavailable");
        await markCancelled(local);
        return { ok: true, appointmentId: aptNum };
      } catch {
        return refuse("schedule_unavailable");
      }
    },

    async rescheduleAppointment(aptNum: string, newSlotId: string, verifiedPatientId: string): Promise<CancelResult> {
      if (!APT_NUM.test(aptNum)) return { ok: false };
      let claimedNew = false;
      let keepClaim = false;
      try {
        const local = await ownRow(aptNum);
        if (!local || local.status !== "booked") return { ok: false };
        if (local.patientId.toLowerCase() !== verifiedPatientId) return { ok: false, error: "not_owner" };
        const [claimed] = await db.update(appointmentSlots).set({ status: "booked" })
          .where(and(eq(appointmentSlots.id, newSlotId), eq(appointmentSlots.status, "open"))).returning();
        if (!claimed) return { ok: false };
        claimedNew = true;
        const slot = await slotWithProvider(newSlotId);
        if (!slot || slot.odProvNum === null || slot.odOp === null) return await giveBack(newSlotId, "schedule_unavailable");
        const checked = await checkOurRow(aptNum, local.odPatNum);
        if (checked.kind === "failed") {
          await releaseSlot(newSlotId);
          return checked.result;
        }
        if (checked.kind === "broken") return await giveBack(newSlotId, "not_found");
        const wall = toOdWall(new Date(slot.startsAt));
        const free = await dayStatus(wall, slot.odOp, aptNum);
        if (free === "unavailable") return await giveBack(newSlotId, "schedule_unavailable");
        if (free === "taken") return await giveBack(newSlotId, "slot_taken", true);
        const sent = await send("PUT", `/appointments/${aptNum}`, { AptDateTime: wall, Op: slot.odOp, ProvNum: slot.odProvNum, Pattern: SLOT_PATTERN });
        let done = okStatus(sent);
        if (!done && uncertain(sent)) {
          const after = await reader.readById(aptNum);
          if (after.outcome === "found") done = after.startLocal === wall && after.active === true;
          else if (after.outcome === "could_not_read") keepClaim = true;
        }
        if (!done) {
          if (keepClaim) return refuse("schedule_unavailable");
          return await giveBack(newSlotId, "schedule_unavailable");
        }
        await db.update(appointmentSlots).set({ status: "open" }).where(eq(appointmentSlots.id, local.slotId));
        await db.update(appointments).set({ slotId: newSlotId }).where(eq(appointments.id, local.id));
        return { ok: true, appointmentId: aptNum };
      } catch {
        if (claimedNew && !keepClaim) await releaseSlot(newSlotId).catch(() => undefined);
        return refuse("schedule_unavailable");
      }
    },
  };

  async function giveBack(slotId: string, error: WriterError, keep = false) {
    if (!keep) await releaseSlot(slotId);
    return refuse(error);
  }

  /** Our local row for an Open Dental AptNum, with the patient's PatNum. */
  async function ownRow(aptNum: string) {
    const [row] = await db.select({
      id: appointments.id, slotId: appointments.slotId, patientId: appointments.patientId, status: appointments.status,
      odPatNum: patients.odPatNum,
    }).from(appointments).innerJoin(patients, eq(appointments.patientId, patients.id)).where(eq(appointments.odAptNum, Number(aptNum)));
    return row as { id: string; slotId: string; patientId: string; status: string; odPatNum: number | null } | undefined;
  }

  async function markCancelled(local: { id: string; slotId: string }) {
    await db.update(appointments).set({ status: "cancelled" }).where(eq(appointments.id, local.id));
    await releaseSlot(local.slotId);
  }

  /**
   * The rule that keeps us off other people's rows: before any PUT, read the row and require our tag, the patient we
   * made for this person, and a Scheduled status.
   */
  async function checkOurRow(aptNum: string, odPatNum: number | null): Promise<{ kind: "ok" } | { kind: "broken" } | { kind: "failed"; result: CancelResult }> {
    const read: ScheduleRead = await reader.readById(aptNum);
    if (read.outcome === "could_not_read") return { kind: "failed", result: refuse("schedule_unavailable") };
    if (read.outcome === "absent") return { kind: "failed", result: refuse("not_found") };
    if (!isOurs(read.note) || (odPatNum !== null && read.patientRef !== String(odPatNum))) return { kind: "failed", result: refuse("not_ours") };
    if (read.active === false) return { kind: "broken" };
    if (read.active !== true) return { kind: "failed", result: refuse("schedule_unavailable") };
    return { kind: "ok" };
  }
}

export type OpenDentalWriter = ReturnType<typeof createOpenDentalWriter>;
