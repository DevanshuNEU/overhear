/* eslint-disable @typescript-eslint/no-explicit-any -- `db` is the postgres-js DB in production and a PGlite DB in
 * tests; their drizzle types don't unify. Same untyped boundary as clinic/service.ts. */
// The demo clinic's writer for Open Dental. This is the ONLY file allowed to POST or PUT to Open Dental
// (src/clinic/boundaries.test.ts checks it).
//
// What it does: books, cancels and reschedules demo appointments as real rows in Open Dental's shared test database, so
// the product can read the real schedule afterwards. Every appointment it makes carries the Note `overhear-demo:<6 hex>`,
// stored on our own row, and every later change requires that EXACT tag and the PatNum stored with it. Patients carry
// their own tag in ChartNumber (the test database drops a Note sent with a new patient), derived from our patient id.
//
// It also retires a patient (retirePatient): the hosted demo calls it from setup when a persona is withdrawn. It breaks the
// retired patient's still-scheduled appointments that carry our exact tag, then renames the Open Dental patient to a
// placeholder (name and a placeholder birth date), but only when the row still carries our patient tag in ChartNumber.
//
// Rules it keeps:
// - Fixed base URL (the reader's), the reader's auth header shape, no redirects. Writes time out at 15 s and reads at 5 s,
//   and a whole tool call has an overall deadline of 10 s. Its own reads are not spaced (0 ms) and never retried; they
//   use their own gate, separate from the 5 s gate that monitoring readers keep.
// - It never logs, and no result or error holds a key, a request body, a response body or a PatNum. Results carry fixed text.
// - Before EVERY write (patient create, book, reschedule, cancel) it takes an attempt: one transaction under an advisory
//   lock counts today's attempts (Eastern day) against the daily cap and this call's attempts against the per-call
//   limit, and inserts one only when both are under. An attempt whose outcome is uncertain still counts.
// - Booking claims the local slot first, then reads that day once and refuses (`slot_taken`) if ANY active row on the
//   operatory overlaps, ours or a stranger's. A stranger's length comes from its Pattern; a row with no readable length
//   counts as a clash. A time that does not carry a Pacific offset (-08:00 or -07:00) is not trusted.
// - Open Dental's wall time is US Pacific. The demo clinic speaks US Eastern. Times are converted by instant, so each
//   zone's own daylight saving rules apply (they switch at different instants, three hours apart).
//
// An UNCERTAIN write is never retried. A write is uncertain when the request left but we got no usable answer: a
// timeout, the call deadline, a dropped connection, or a 5xx (the server may have committed before failing). Then we do
// not send it again. We read instead, with a fresh 5 s limit of its own:
//   book:       list the day and look for our exact tag with the same PatNum, Op and start. Found: the booking happened,
//               adopt that AptNum. Not found: release the local slot and report schedule_unavailable. The list itself
//               failing: we cannot tell, so we KEEP the local slot claimed (a row may exist) and report schedule_unavailable.
//   cancel:     read the row by number. Broken: it happened. Anything else: it did not, and we report unavailable.
//   reschedule: read the row by number. Start equals the new time: it happened. Anything else: it did not.
// A 400, 401, 403 or 429 means Open Dental refused or never ran the request, so there is nothing to look up.
// Residual risk: a write still in flight at the server could land after our lookup. Its tagged row then blocks that time
// for the next booking (the overlap check sees it), and the slot is cleaned up by hand. That is accepted for a demo.
import { and, count, eq, gte, sql } from "drizzle-orm";
import { isLocalMode } from "@/pull/local";
import { demoOdMapping } from "@/demo/providers";
import { appointmentSlots, appointments, odWriteAttempts, patients, providers } from "@/db/schema";
import { localDate, toLocalIso, zonedInstant } from "@/lib/clinic-time";
import { OPEN_DENTAL_BASE, createOpenDentalReader, type Sleep } from "@/schedule/opendental/client";
import { isOpenDentalKeyShaped, type OpenDentalKeys } from "@/schedule/opendental/keys";
import type { FoundRead } from "@/schedule/types";

/** Every tag we write starts with this. It is only the front of a tag: ownership always compares the whole tag. */
export const DEMO_TAG_PREFIX = "overhear-demo:";
/** Open Dental's wall clock (the test database runs on US Pacific). */
export const OD_WALL_TZ = "America/Los_Angeles";
export const DEFAULT_DAILY_CAP = 25;
/** Most writes one call may make. */
export const DEFAULT_CALL_LIMIT = 3;
/** How long one demo appointment holds its operatory. */
export const SLOT_MINUTES = 60;
/** Pattern is one character per 5 minutes ("/" with the provider, "X" without). This is 60 minutes: "//XXXXXXXX//". */
export const SLOT_PATTERN = `//${"X".repeat(SLOT_MINUTES / 5 - 4)}//`;

const WRITE_TIMEOUT_MS = 15_000;
const READ_TIMEOUT_MS = 5_000;
const DEADLINE_MS = 10_000;
/** Call ids of retirement writes start with this, so their attempts can be counted apart. */
const RETIRE_PREFIX = "retire:";
/** Most retirement attempts in one Eastern day, in total. */
const RETIRE_DAILY_MAX = 3;
/** Attempts of the daily cap that retirement never takes: they are for visitors. */
const RETIRE_RESERVE = 5;
/** What a retired patient is renamed to on Open Dental. A valid date, so the API takes it. */
const RETIRED_FIRST = "Retired";
const RETIRED_LAST = "Demo Patient";
const RETIRED_BIRTHDATE = "1900-01-01";
/** AptNum is at most 9 digits. */
export const APT_NUM = /^[1-9]\d{0,8}$/;
const WALL = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;
/** Pacific standard and daylight offsets. Any other offset means the time is not in the zone we convert to. */
const PACIFIC_OFFSETS = [-480, -420];
/** Arbitrary constant: every attempt takes this lock, so the count and the insert cannot interleave. */
const LOCK_KEY = 116_001;
/** First half of the two-int advisory lock key that serializes one AptNum (the second half is the AptNum). */
const APT_LOCK_CLASS = 116_002;

export type WriterError = "slot_taken" | "schedule_unavailable" | "daily_cap_reached" | "call_limit_reached" | "not_found" | "not_ours" | "not_changeable";
export type WriterResult = { ok: true; appointmentId: string } | { ok: false; error?: WriterError; message?: string };
export type CancelResult = { ok: true; appointmentId: string } | { ok: false; error?: WriterError | "not_owner"; message?: string };

const SAY: Record<WriterError, string> = {
  slot_taken: "That time was just taken by someone else. Offer the caller another time.",
  // The change was refused or never sent: we know nothing happened.
  schedule_unavailable: "The clinic schedule is not reachable right now, so nothing was changed. Tell the caller and offer to try again.",
  daily_cap_reached: "The demo has reached its limit of bookings for today. Tell the caller it cannot book more today and to try again tomorrow.",
  call_limit_reached: "This call has made as many changes as the demo allows. Tell the caller to call back for anything more.",
  not_found: "That appointment is no longer on the schedule.",
  not_ours: "That appointment was not made by this demo, so it cannot be changed here.",
  not_changeable: "That appointment can no longer be changed here. Tell the caller to contact the clinic.",
};
// The change was sent and we cannot tell whether it landed. Never say "nothing was changed" for this.
const UNCONFIRMED = "The clinic could not confirm the change. Tell the caller it may or may not have gone through, and not to count on it until the clinic confirms.";
const OWN_ROW_TAKEN = "That time is already booked on this clinic's schedule. Offer the caller another time.";
const unconfirmed = () => refuse("schedule_unavailable", UNCONFIRMED);
const refuse = (error: WriterError, message: string = SAY[error]): { ok: false; error: WriterError; message: string } => ({ ok: false, error, message });

export type WriterOptions = {
  db: any;
  keys: OpenDentalKeys;
  /** The network. Tests pass a fake; the base URL stays fixed either way. */
  fetch?: typeof fetch;
  now?: () => Date;
  sleep?: Sleep;
  /** Spacing between the writer's own reads (default 0: the test key showed no throttling). */
  minGapMs?: number;
  /** One write's timeout (default 15 s). */
  timeoutMs?: number;
  /** One read's timeout (default 5 s, or the write timeout when that is shorter). */
  readTimeoutMs?: number;
  /** The whole tool call's deadline (default 10 s). */
  deadlineMs?: number;
  /** Open Dental write attempts per Eastern day (default 25). */
  dailyCap?: number;
  /** Open Dental write attempts per call id (default 3). */
  callLimit?: number;
};

/** "2027-03-14 06:00:00": the instant as Open Dental's wall clock reads it. */
export function toOdWall(instant: Date): string {
  return toLocalIso(instant, OD_WALL_TZ).slice(0, 19).replace("T", " ");
}

/** The ChartNumber we give a patient: our prefix and six hex digits of our own patient id. Exactly 20 characters. */
export function patientTag(patientId: string): string {
  return `${DEMO_TAG_PREFIX}${patientId.replace(/-/g, "").slice(0, 6).toLowerCase()}`;
}

const wallMinutes = (wall: string): number | null => {
  const m = WALL.exec(wall);
  return m === null ? null : Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 60_000;
};

/** A start we can compare with our Pacific wall time: it has an offset, and it is a Pacific one. */
const pacific = (read: FoundRead) => read.startLocal === null || (read.startOffsetMinutes !== null && PACIFIC_OFFSETS.includes(read.startOffsetMinutes));

type Sent = { dropped: boolean; status: number; text: string };
type Run = { callId: string; signal: AbortSignal };
type Day = { kind: "free" } | { kind: "unavailable" } | { kind: "taken"; recordId: string | null };
type Local = { id: string; slotId: string; patientId: string; status: string; odPatNum: number | null; odTag: string | null; odCallId: string | null };

export function createOpenDentalWriter(options: WriterOptions) {
  // A local copy only reads the clinic's schedule. No writer exists there, however it was set up.
  if (isLocalMode()) throw new Error("The Open Dental writer is turned off on a local copy.");
  const { db } = options;
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMs ?? WRITE_TIMEOUT_MS;
  const readTimeoutMs = options.readTimeoutMs ?? Math.min(READ_TIMEOUT_MS, timeoutMs);
  const deadlineMs = options.deadlineMs ?? DEADLINE_MS;
  const dailyCap = options.dailyCap ?? DEFAULT_DAILY_CAP;
  const callLimit = options.callLimit ?? DEFAULT_CALL_LIMIT;
  if (!isOpenDentalKeyShaped(options.keys?.developerKey) || !isOpenDentalKeyShaped(options.keys?.customerKey)) {
    throw new Error("The Open Dental keys are not usable.");
  }
  // Held in this closure only, never a property of anything we return.
  const authorization = `ODFHIR ${options.keys.developerKey}/${options.keys.customerKey}`;
  const reader = createOpenDentalReader({
    keys: options.keys, fetch: doFetch, now: () => now().getTime(), sleep: options.sleep, minGapMs: options.minGapMs ?? 0,
    maxAttempts: 1, gateName: "clinic-writer", timeoutMs: readTimeoutMs,
  });

  const newRun = (callId: string): Run => ({ callId, signal: AbortSignal.timeout(deadlineMs) });
  /** A fresh, short limit for the read that settles an uncertain write: the call deadline has often passed by then. */
  const recovery = (): AbortSignal => AbortSignal.timeout(readTimeoutMs);

  /** One request, with its own timeout and the call's deadline. Never throws, and drops every error text. */
  async function send(method: "GET" | "POST" | "PUT", path: string, signal: AbortSignal, body?: unknown): Promise<Sent> {
    // Checked on every request, so a copy switched to local mode after this writer was made still sends no write.
    if (method !== "GET" && isLocalMode()) return { dropped: true, status: 0, text: "" };
    try {
      const res = await doFetch(`${OPEN_DENTAL_BASE}${path}`, {
        method,
        headers: { Authorization: authorization, Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(method === "GET" ? readTimeoutMs : timeoutMs)]),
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
  // Exactly what Open Dental says when a PatNum does not exist.
  const PATIENT_MISSING = "Patient not found.";

  async function releaseSlot(slotId: string) {
    await db.update(appointmentSlots).set({ status: "open" }).where(eq(appointmentSlots.id, slotId));
  }

  /**
   * Takes one write attempt, or says why not. One transaction under an advisory lock: count today's attempts and this
   * call's, insert one only when both are under their limits.
   */
  async function reserve(callId: string, kind: "patient" | "book" | "reschedule" | "cancel"): Promise<"ok" | "daily_cap_reached" | "call_limit_reached"> {
    const at = now();
    const [y, m, d] = localDate(at).split("-").map(Number);
    const dayStart = zonedInstant(y, m, d, 0);
    return db.transaction(async (tx: any) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${LOCK_KEY})`);
      const [today] = await tx.select({ n: count() }).from(odWriteAttempts).where(gte(odWriteAttempts.createdAt, dayStart));
      if (Number(today?.n ?? 0) >= dailyCap) return "daily_cap_reached";
      // Retirement writes (setup, not a caller) are a small side budget: at most RETIRE_DAILY_MAX a day in total, and never
      // into the last RETIRE_RESERVE attempts of the day, which stay for visitors. A write Open Dental keeps refusing
      // therefore cannot use up the day however often setup retries.
      if (callId.startsWith(RETIRE_PREFIX)) {
        if (Number(today?.n ?? 0) >= dailyCap - RETIRE_RESERVE) return "daily_cap_reached";
        const [retiring] = await tx.select({ n: count() }).from(odWriteAttempts)
          .where(and(gte(odWriteAttempts.createdAt, dayStart), sql`${odWriteAttempts.callId} like ${RETIRE_PREFIX + "%"}`));
        if (Number(retiring?.n ?? 0) >= RETIRE_DAILY_MAX) return "daily_cap_reached";
      }
      const [mine] = await tx.select({ n: count() }).from(odWriteAttempts).where(eq(odWriteAttempts.callId, callId));
      if (Number(mine?.n ?? 0) >= callLimit) return "call_limit_reached";
      await tx.insert(odWriteAttempts).values({ callId, kind, createdAt: at });
      return "ok";
    });
  }

  /** The patient's PatNum on Open Dental, re-creating the patient when it is gone or is not ours. */
  async function ensurePatient(run: Run, persona: { id: string; name: string; dob: string; odPatNum: number | null }): Promise<{ ok: true; patNum: number } | { ok: false; error: WriterError }> {
    const tag = patientTag(persona.id);
    if (persona.odPatNum !== null && persona.odPatNum !== undefined) {
      const got = await send("GET", `/patients/${persona.odPatNum}`, run.signal);
      if (got.dropped) return { ok: false, error: "schedule_unavailable" };
      if (okStatus(got)) {
        const row = parse(got.text);
        if (!isRow(row)) return { ok: false, error: "schedule_unavailable" };
        // A reset can hand the same PatNum to someone else's patient. Only the exact tag of this patient is ours.
        if (row.PatNum === persona.odPatNum && row.ChartNumber === tag) return { ok: true, patNum: persona.odPatNum };
      } else if (!(got.status === 404 && parse(got.text) === PATIENT_MISSING)) {
        return { ok: false, error: "schedule_unavailable" };
      }
      // Missing, or not ours any more: fall through and make a new one.
    }
    const taken = await reserve(run.callId, "patient");
    if (taken !== "ok") return { ok: false, error: taken };
    const parts = persona.name.trim().split(/\s+/);
    const lName = parts.length > 1 ? parts[parts.length - 1] : parts[0];
    const fName = parts.length > 1 ? parts.slice(0, -1).join(" ") : "Demo";
    // Never retried: if this create is uncertain a stray tagged patient may exist. It is harmless and the next booking
    // makes a fresh one.
    const made = await send("POST", "/patients", run.signal, { LName: lName, FName: fName, Birthdate: persona.dob, ChartNumber: tag });
    if (!okStatus(made)) return { ok: false, error: "schedule_unavailable" };
    const row = parse(made.text);
    if (!isRow(row) || !Number.isInteger(row.PatNum)) return { ok: false, error: "schedule_unavailable" };
    const patNum = row.PatNum as number;
    await db.update(patients).set({ odPatNum: patNum }).where(eq(patients.id, persona.id));
    return { ok: true, patNum };
  }

  /** Does any active row on this operatory overlap [wall, wall + SLOT_MINUTES)? `ignore` is a row of ours being moved. */
  async function dayStatus(run: Run, wall: string, op: number, ignore?: string): Promise<Day> {
    const listing = await reader.listDay(wall.slice(0, 10), run.signal);
    if (listing.outcome !== "listed") return { kind: "unavailable" };
    const start = wallMinutes(wall)!;
    const end = start + SLOT_MINUTES;
    let clash: Day | null = null;
    for (const read of listing.reads) {
      // A row we cannot read could be sitting on the slot: we cannot say the slot is free.
      if (read.outcome !== "found") return { kind: "unavailable" };
      if (read.recordId === ignore) continue;
      if (!pacific(read)) return { kind: "unavailable" };
      if (read.active === false || (read.op !== null && read.op !== op)) continue;
      const theirs = read.startLocal === null ? null : wallMinutes(read.startLocal);
      // An unknown start or length cannot be shown clear of our slot, so it counts as a clash.
      if (theirs === null || read.lengthMinutes === null || (theirs < end && theirs + read.lengthMinutes > start)) clash ??= { kind: "taken", recordId: read.recordId };
    }
    return clash ?? { kind: "free" };
  }

  /** Our row for this tag, PatNum, operatory and start, among the day's rows. */
  async function findByTag(wall: string, tag: string, patNum: number, op: number): Promise<FoundRead | "none" | "unknown"> {
    const listing = await reader.listDay(wall.slice(0, 10), recovery());
    if (listing.outcome !== "listed") return "unknown";
    const hit = listing.reads.find((r): r is FoundRead =>
      r.outcome === "found" && r.note === tag && r.patientRef === String(patNum) && r.op === op && r.startLocal === wall && pacific(r));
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
    return { startsAt: row.startsAt as Date, odProvNum: (row.odProvNum ?? fallback?.odProvNum ?? null) as number | null, odOp: (row.odOp ?? fallback?.odOp ?? null) as number | null };
  }

  /** Our local row for an Open Dental AptNum that is still booked. `x` is the database or an open transaction. */
  async function ownRow(aptNum: string, x: any = db): Promise<Local | undefined> {
    const [row] = await x.select({
      id: appointments.id, slotId: appointments.slotId, patientId: appointments.patientId, status: appointments.status,
      odPatNum: appointments.odPatNum, odTag: appointments.odTag, odCallId: appointments.odCallId,
    }).from(appointments).where(and(eq(appointments.odAptNum, Number(aptNum)), eq(appointments.status, "booked")));
    return row as Local | undefined;
  }

  /** The two local updates for a cancel. Call inside a transaction. */
  async function commitCancel(tx: any, local: { id: string; slotId: string }) {
    await tx.update(appointments).set({ status: "cancelled" }).where(eq(appointments.id, local.id));
    await tx.update(appointmentSlots).set({ status: "open" }).where(eq(appointmentSlots.id, local.slotId));
  }

  /**
   * Runs `fn` in one transaction that holds a Postgres advisory lock on this AptNum, so two changes to one appointment
   * cannot interleave their Open Dental write and their local commit. The lock is released when the transaction ends. The
   * call deadline bounds how long it is held. `fn` must use `tx` for every local read and write, and must recheck the
   * local row first, because the row may have changed while this call waited.
   */
  async function withAptLock<T>(aptNum: string, fn: (tx: any) => Promise<T>): Promise<T> {
    return db.transaction(async (tx: any) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${APT_LOCK_CLASS}, ${Number(aptNum)})`);
      return fn(tx);
    });
  }

  /** The read-back after a write that may or may not have landed must show the whole row is as we meant it. */
  const isOurRowAt = (r: FoundRead, local: Local, want: { wall?: string; op?: number; provNum?: number }) =>
    local.odTag !== null && local.odPatNum !== null && r.note === local.odTag && r.patientRef === String(local.odPatNum) && pacific(r) &&
    (want.wall === undefined || r.startLocal === want.wall) && (want.op === undefined || r.op === want.op) && (want.provNum === undefined || r.provNum === want.provNum);

  /**
   * The rule that keeps us off other people's rows: before any PUT, read the row and require the EXACT tag we stored for
   * it, the PatNum we stored with it, and a Scheduled status. A reused AptNum with another tag is refused.
   */
  async function checkOurRow(run: Run, aptNum: string, local: Local): Promise<{ kind: "ok" } | { kind: "broken" } | { kind: "failed"; result: CancelResult }> {
    const read = await reader.readById(aptNum, run.signal);
    if (read.outcome === "could_not_read") return { kind: "failed", result: refuse("schedule_unavailable") };
    if (read.outcome === "absent") return { kind: "failed", result: refuse("not_found") };
    if (local.odTag === null || local.odPatNum === null || read.note !== local.odTag || read.patientRef !== String(local.odPatNum)) {
      return { kind: "failed", result: refuse("not_ours") };
    }
    if (read.status === "Broken") return { kind: "broken" };
    // Complete and ASAP count as active but are not ours to change: only a Scheduled appointment is written.
    if (read.status !== "Scheduled") return { kind: "failed", result: refuse("not_changeable") };
    return { kind: "ok" };
  }

  async function giveBack(slotId: string, error: WriterError, keep = false, message?: string) {
    if (!keep) await releaseSlot(slotId);
    return refuse(error, message);
  }

  return {
    async bookAppointment(callId: string, patientId: string, slotId: string): Promise<WriterResult> {
      const run = newRun(callId);
      // Claim the slot locally first, so two callers in this app cannot both get it.
      const [claimed] = await db.update(appointmentSlots).set({ status: "booked" })
        .where(and(eq(appointmentSlots.id, slotId), eq(appointmentSlots.status, "open"))).returning();
      if (!claimed) return { ok: false };
      let keepClaim = false;
      try {
        const slot = await slotWithProvider(slotId);
        if (!slot || slot.odProvNum === null || slot.odOp === null) return await giveBack(slotId, "schedule_unavailable");
        const wall = toOdWall(new Date(slot.startsAt));
        const [persona] = await db.select().from(patients).where(eq(patients.id, patientId));
        if (!persona) {
          await releaseSlot(slotId);
          return { ok: false };
        }
        const patient = await ensurePatient(run, persona);
        if (!patient.ok) return await giveBack(slotId, patient.error);
        const day = await dayStatus(run, wall, slot.odOp);
        if (day.kind === "unavailable") return await giveBack(slotId, "schedule_unavailable");
        if (day.kind === "taken") {
          // Open Dental has a row there. The local slot stays booked so the agent stops offering it.
          const mine = day.recordId === null ? [] : await db.select({ id: appointments.id }).from(appointments).where(eq(appointments.odAptNum, Number(day.recordId)));
          return refuse("slot_taken", mine.length > 0 ? OWN_ROW_TAKEN : SAY.slot_taken);
        }
        const attempt = await reserve(callId, "book");
        if (attempt !== "ok") return await giveBack(slotId, attempt);
        const tag = newTag();
        const sent = await send("POST", "/appointments", run.signal, {
          PatNum: patient.patNum, AptDateTime: wall, Op: slot.odOp, ProvNum: slot.odProvNum, Pattern: SLOT_PATTERN, Note: tag,
        });
        let aptNum: number | null = null;
        if (okStatus(sent)) {
          const row = parse(sent.text);
          if (isRow(row) && Number.isInteger(row.AptNum)) aptNum = row.AptNum as number;
        }
        if (aptNum === null) {
          // A 2xx we could not read, a drop, a timeout or a 5xx: do not send again. Look for our tag instead.
          if (!sent.dropped && !uncertain(sent) && !okStatus(sent)) return await giveBack(slotId, "schedule_unavailable");
          const found = await findByTag(wall, tag, patient.patNum, slot.odOp);
          if (found === "none") return await giveBack(slotId, "schedule_unavailable");
          if (found === "unknown") {
            keepClaim = true;
            return unconfirmed();
          }
          aptNum = Number(found.recordId);
        }
        // The row exists on Open Dental from here on, so the local slot is not given back whatever happens next.
        keepClaim = true;
        await db.insert(appointments).values({ slotId, patientId, odAptNum: aptNum, odPatNum: patient.patNum, odTag: tag, odCallId: callId });
        return { ok: true, appointmentId: String(aptNum) };
      } catch {
        if (!keepClaim) await releaseSlot(slotId).catch(() => undefined);
        // keepClaim means the write is out and we could not finish: say so.
        return keepClaim ? unconfirmed() : refuse("schedule_unavailable");
      }
    },

    async cancelAppointment(callId: string, aptNum: string, verifiedPatientId: string): Promise<CancelResult> {
      if (!APT_NUM.test(aptNum)) return { ok: false };
      const run = newRun(callId);
      let putSent = false;
      try {
        const local = await ownRow(aptNum);
        if (!local) return { ok: false };
        // Everyone who verifies as a persona is that persona, so the booking must be this call's own. Checked first, so any
        // booking that is not this call's gets the same answer as no booking, whoever it belongs to.
        if (local.odCallId !== callId) return { ok: false };
        if (local.patientId.toLowerCase() !== verifiedPatientId) return { ok: false, error: "not_owner" };
        const checked = await checkOurRow(run, aptNum, local);
        if (checked.kind === "failed") return checked.result;
        if (checked.kind === "broken") {
          await db.transaction((tx: any) => commitCancel(tx, local));
          return { ok: true, appointmentId: aptNum };
        }
        const attempt = await reserve(callId, "cancel");
        if (attempt !== "ok") return refuse(attempt);
        return await withAptLock(aptNum, async (tx): Promise<CancelResult> => {
          // Another change may have finished while this one waited for the lock.
          const again = await ownRow(aptNum, tx);
          if (!again || again.slotId !== local.slotId || again.odTag !== local.odTag) return { ok: false };
          putSent = true;
          const sent = await send("PUT", `/appointments/${aptNum}/Break`, run.signal, { sendToUnscheduledList: "false" });
          let done = okStatus(sent);
          let sure = true; // do we know the outcome?
          if (!done && uncertain(sent)) {
            const after = await reader.readById(aptNum, recovery());
            if (after.outcome === "found") done = isOurRowAt(after, local, {}) && after.status === "Broken";
            else sure = false;
          }
          if (!done) return sure ? refuse("schedule_unavailable") : unconfirmed();
          await commitCancel(tx, local);
          return { ok: true, appointmentId: aptNum };
        });
      } catch {
        return putSent ? unconfirmed() : refuse("schedule_unavailable");
      }
    },

    /**
     * Withdraws a demo patient from Open Dental, for setup when a persona is retired. Never logs, and never returns a name,
     * a date of birth or a PatNum.
     *   1. For each of our still-booked appointments of this patient: read the row, and only when it carries our exact tag and
     *      PatNum, break it (PUT /appointments/{AptNum}/Break). A row that is already broken or gone counts as freed. A row
     *      that is not ours, or is not Scheduled, is left alone and not freed.
     *   2. For each PatNum: read the patient (GET /patients/{PatNum}). Gone, or no longer carrying our ChartNumber tag (a reset
     *      handed the number to someone else): nothing of ours is there. Ours: rename it with PUT /patients/{PatNum} and
     *      { FName, LName, Birthdate } set to a placeholder.
     * ok: true only when every step is settled. Any step we cannot settle gives ok: false, so the caller keeps its local rows
     * and tries again later. `freed` lists the AptNums that are no longer active on Open Dental.
     */
    async retirePatient(patientId: string, odPatNums: number[], apts: { aptNum: number; odTag: string | null; odPatNum: number | null }[]): Promise<{ ok: true; freed: number[] } | { ok: false }> {
      const freed: number[] = [];
      // Attempts are counted per call id, so each try is its own: a retry in the next setup window is not blocked by the last one.
      const tryId = crypto.randomUUID().slice(0, 8);
      try {
        for (const apt of apts) {
          const run = newRun(`${RETIRE_PREFIX}${patientId}`);
          const aptNum = String(apt.aptNum);
          const local = { odTag: apt.odTag, odPatNum: apt.odPatNum } as Local;
          const checked = await checkOurRow(run, aptNum, local);
          if (checked.kind === "broken") {
            freed.push(apt.aptNum);
            continue;
          }
          if (checked.kind === "failed") {
            const error = checked.result.ok ? undefined : checked.result.error;
            if (error === "not_found") freed.push(apt.aptNum);
            else if (error === "schedule_unavailable") return { ok: false };
            continue; // not_ours or not_changeable: not ours to touch, and its slot is not freed
          }
          if ((await reserve(`${RETIRE_PREFIX}${tryId}:${aptNum}`, "cancel")) !== "ok") return { ok: false };
          const sent = await send("PUT", `/appointments/${aptNum}/Break`, run.signal, { sendToUnscheduledList: "false" });
          let done = okStatus(sent);
          if (!done && uncertain(sent)) {
            const after = await reader.readById(aptNum, recovery());
            done = after.outcome === "found" && after.note === apt.odTag && after.status === "Broken";
          }
          if (!done) return { ok: false };
          freed.push(apt.aptNum);
        }
        const tag = patientTag(patientId);
        for (const patNum of odPatNums) {
          const run = newRun(`${RETIRE_PREFIX}${patientId}`);
          const got = await send("GET", `/patients/${patNum}`, run.signal);
          if (got.dropped) return { ok: false };
          if (got.status === 404 && parse(got.text) === PATIENT_MISSING) continue;
          if (!okStatus(got)) return { ok: false };
          const row = parse(got.text);
          if (!isRow(row)) return { ok: false };
          if (row.ChartNumber !== tag) continue; // not ours (a reset reused the number)
          if (row.FName === RETIRED_FIRST && row.LName === RETIRED_LAST && row.Birthdate === RETIRED_BIRTHDATE) continue; // already renamed
          if ((await reserve(`${RETIRE_PREFIX}${tryId}:patient`, "patient")) !== "ok") return { ok: false };
          const sent = await send("PUT", `/patients/${patNum}`, run.signal, { FName: RETIRED_FIRST, LName: RETIRED_LAST, Birthdate: RETIRED_BIRTHDATE });
          let done = okStatus(sent);
          if (!done && uncertain(sent)) {
            const again = await send("GET", `/patients/${patNum}`, recovery());
            const after = okStatus(again) ? parse(again.text) : undefined;
            done = isRow(after) && after.FName === RETIRED_FIRST && after.LName === RETIRED_LAST;
          }
          if (!done) return { ok: false };
        }
        return { ok: true, freed };
      } catch {
        return { ok: false };
      }
    },

    async rescheduleAppointment(callId: string, aptNum: string, newSlotId: string, verifiedPatientId: string): Promise<CancelResult> {
      if (!APT_NUM.test(aptNum)) return { ok: false };
      const run = newRun(callId);
      let claimedNew = false;
      let keepClaim = false;
      try {
        const local = await ownRow(aptNum);
        if (!local) return { ok: false };
        // Everyone who verifies as a persona is that persona, so the booking must be this call's own. Checked first, so any
        // booking that is not this call's gets the same answer as no booking, whoever it belongs to.
        if (local.odCallId !== callId) return { ok: false };
        if (local.patientId.toLowerCase() !== verifiedPatientId) return { ok: false, error: "not_owner" };
        const [claimed] = await db.update(appointmentSlots).set({ status: "booked" })
          .where(and(eq(appointmentSlots.id, newSlotId), eq(appointmentSlots.status, "open"))).returning();
        if (!claimed) return { ok: false };
        claimedNew = true;
        const slot = await slotWithProvider(newSlotId);
        if (!slot || slot.odProvNum === null || slot.odOp === null) return await giveBack(newSlotId, "schedule_unavailable");
        const checked = await checkOurRow(run, aptNum, local);
        if (checked.kind === "failed") {
          await releaseSlot(newSlotId);
          return checked.result;
        }
        if (checked.kind === "broken") return await giveBack(newSlotId, "not_found");
        const wall = toOdWall(new Date(slot.startsAt));
        const day = await dayStatus(run, wall, slot.odOp, aptNum);
        if (day.kind === "unavailable") return await giveBack(newSlotId, "schedule_unavailable");
        if (day.kind === "taken") {
          const mine = day.recordId === null ? [] : await db.select({ id: appointments.id }).from(appointments).where(eq(appointments.odAptNum, Number(day.recordId)));
          return await giveBack(newSlotId, "slot_taken", true, mine.length > 0 ? OWN_ROW_TAKEN : SAY.slot_taken);
        }
        const attempt = await reserve(callId, "reschedule");
        if (attempt !== "ok") return await giveBack(newSlotId, attempt);
        const { odOp, odProvNum } = slot;
        return await withAptLock(aptNum, async (tx): Promise<CancelResult> => {
          // Another change may have finished while this one waited for the lock. Then this one stops, untouched.
          const again = await ownRow(aptNum, tx);
          if (!again || again.slotId !== local.slotId || again.odTag !== local.odTag) {
            await tx.update(appointmentSlots).set({ status: "open" }).where(eq(appointmentSlots.id, newSlotId));
            claimedNew = false;
            return refuse("schedule_unavailable");
          }
          const sent = await send("PUT", `/appointments/${aptNum}`, run.signal, { AptDateTime: wall, Op: odOp, ProvNum: odProvNum, Pattern: SLOT_PATTERN });
          let done = okStatus(sent);
          let sure = true; // do we know the outcome?
          if (!done && uncertain(sent)) {
            const after = await reader.readById(aptNum, recovery());
            if (after.outcome === "found") done = after.active === true && isOurRowAt(after, local, { wall, op: odOp, provNum: odProvNum });
            else sure = false;
          }
          if (!done) {
            if (!sure) {
              keepClaim = true;
              return unconfirmed();
            }
            await tx.update(appointmentSlots).set({ status: "open" }).where(eq(appointmentSlots.id, newSlotId));
            claimedNew = false;
            return refuse("schedule_unavailable");
          }
          // The move happened on Open Dental, so both local changes land with it, or the whole transaction fails.
          keepClaim = true;
          await tx.update(appointmentSlots).set({ status: "open" }).where(eq(appointmentSlots.id, local.slotId));
          await tx.update(appointments).set({ slotId: newSlotId }).where(eq(appointments.id, local.id));
          return { ok: true, appointmentId: aptNum };
        });
      } catch {
        if (claimedNew && !keepClaim) await releaseSlot(newSlotId).catch(() => undefined);
        return keepClaim ? unconfirmed() : refuse("schedule_unavailable");
      }
    },
  };
}

export type OpenDentalWriter = ReturnType<typeof createOpenDentalWriter>;
