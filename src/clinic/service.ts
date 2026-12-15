/* eslint-disable @typescript-eslint/no-explicit-any -- `db` must accept both the postgres-js DB
 * (production) and the PGlite test DB (createTestDb); their drizzle instance/transaction types
 * don't unify, so this service is intentionally untyped at the driver boundary. */
import { and, desc, eq } from "drizzle-orm";
import type { DB } from "@/db/client";
import { appointmentSlots, appointments, patients, providers, actionEvents } from "@/db/schema";
import type { Slot, ToolName } from "@/clinic/types";
import { resolveProvider } from "@/clinic/provider-match";
import { forCaller, inClinicHours, localDate, toLocalIso } from "@/lib/clinic-time";
import { clinicBackendSettings } from "@/lib/env";
import { APT_NUM, createOpenDentalWriter, type OpenDentalWriter } from "@/clinic/opendental-writer";
import { resolveWriterOdKeys } from "@/clinic/od-keys";
import { isRetiredPersona } from "@/demo/retired";
import { isLocalMode } from "@/pull/local";
import { personaPhoneLast4 } from "@/demo/personas";

type Out<R> = { result: R };

// Why a change was refused. Returned to the agent so it can tell the caller,
// and logged so the QA pipeline sees the attempt.
// The last five come from the Open Dental writer; `message` is then something the agent can say to the caller.
type Refusal = "not_verified" | "not_owner" | "invalid_id" | "slot_taken" | "schedule_unavailable" | "daily_cap_reached" | "call_limit_reached" | "not_found" | "not_ours" | "not_changeable";
type Change = { ok: boolean; error?: Refusal; appointmentId?: string; message?: string };

// With CLINIC_BACKEND=opendental the appointmentId the agent holds is Open Dental's AptNum, not a uuid.
// The agent may send the number as a JSON number; a safe integer is turned into the string the writer takes.
const aptNumOf = (v: unknown): string => (typeof v === "number" && Number.isSafeInteger(v) ? String(v) : typeof v === "string" ? v : "");

// How many slots one availability check returns. Applied before logging, so
// the log holds exactly what the agent was shown.
export const MAX_SLOTS_OFFERED = 20;

// A spoken provider name is a few words. Anything longer is not matched, and the clinic's list is capped too.
const MAX_PROVIDER_NAME_CHARS = 100;
const MAX_PROVIDERS_LISTED = 20;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const allUuids = (...ids: unknown[]) => ids.every((id) => typeof id === "string" && UUID.test(id));

// Real mishearings of patients' names score 0.74 to 0.79 against the name on
// file ("Marisol Vasques" vs "Marisol Vazquez"); unrelated names score
// under 0.5. The exact DOB match does most of the work; this only has to tell
// apart people who share a birthday.
const NAME_MATCH_THRESHOLD = 0.65;

const letters = (s: string) => s.toLowerCase().replace(/[^a-z]/g, "");

// 1 - normalized Levenshtein distance over letters only, so case, spacing and
// punctuation from the transcript don't count against the caller.
export function nameSimilarity(a: string, b: string): number {
  const x = letters(a), y = letters(b);
  if (!x || !y) return 0;
  let prev = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i++) {
    const cur = [i];
    for (let j = 1; j <= y.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return 1 - prev[y.length] / Math.max(x.length, y.length);
}

export function makeClinicService(
  db: DB | any,
  now: () => Date = () => new Date(),
  opts: { toolCallId?: string | null; backend?: "local" | "opendental"; writer?: OpenDentalWriter } = {},
) {
  // `local` unless asked otherwise. Read from CLINIC_BACKEND alone, so nothing else in the env is needed.
  const useOpenDental = (opts.backend ?? clinicBackendSettings().backend) === "opendental";
  let writerPromise: Promise<OpenDentalWriter> | undefined;
  // The Open Dental writer, made on first use from the env keys (resolveWriterOdKeys; never the stored keys file). No keys is the same to the caller as an
  // unreachable schedule, and the error text never reaches the agent.
  const writer = (): Promise<OpenDentalWriter> =>
    (writerPromise ??= opts.writer
      ? Promise.resolve(opts.writer)
      : resolveWriterOdKeys().then((keys) => createOpenDentalWriter({ db, keys, now, dailyCap: clinicBackendSettings().dailyCap })));
  const unavailable: Change = { ok: false, error: "schedule_unavailable", message: "The clinic schedule is not reachable right now, so nothing was changed. Tell the caller and offer to try again." };
  const viaWriter = async (run: (w: OpenDentalWriter) => Promise<Change>): Promise<Change> => {
    let w: OpenDentalWriter;
    try {
      // A local copy only reads the clinic's schedule: no write path runs, whatever writer was handed in.
      if (isLocalMode()) return unavailable;
      w = await writer();
    } catch {
      return unavailable;
    }
    return run(w);
  };
  async function log(callId: string, tool: ToolName, args: unknown, result: unknown, ok: boolean) {
    await db.insert(actionEvents).values({ callId, tool, args, result, ok, ts: now(), toolCallId: opts.toolCallId ?? null });
  }
  // The patient most recently verified on this call, from this call's own
  // action log. A change is allowed only for that patient. If the latest
  // timestamp holds successful verifications of different patients, the order
  // between them is unknown, so no one counts as verified.
  async function verifiedPatientId(callId: string): Promise<string | null> {
    const rows = await db.select().from(actionEvents)
      .where(and(eq(actionEvents.callId, callId), eq(actionEvents.tool, "verify_patient")))
      .orderBy(desc(actionEvents.ts));
    const verified = rows.filter((r: any) => r.result?.verified === true);
    if (verified.length === 0) return null;
    const latest = new Date(verified[0].ts).getTime();
    const ids = new Set<string>(verified
      .filter((r: any) => new Date(r.ts).getTime() === latest)
      .map((r: any) => String(r.result.patientId).toLowerCase()));
    return ids.size === 1 ? [...ids][0] : null;
  }
  // Every change runs through here: refusals and successes are both logged.
  async function change(
    callId: string, tool: ToolName, args: unknown,
    run: (patientId: string) => Promise<Change>, ids: unknown[], idsOk = true,
  ): Promise<Out<Change>> {
    let result: Change;
    const patientId = await verifiedPatientId(callId);
    if (!allUuids(...ids) || !idsOk) result = { ok: false, error: "invalid_id" };
    else if (!patientId) result = { ok: false, error: "not_verified" };
    else result = await run(patientId);
    await log(callId, tool, args, result, result.ok);
    return { result };
  }
  return {
    async checkAvailability(callId: string, args: { providerName?: string; date?: string }, callerTimeZone?: string): Promise<Out<{ slots: Slot[]; provider?: string; providers?: string[]; note?: string }>> {
      // Which doctor a spoken name means. The caller says "Osei" and speech-to-text writes "Ozay", so a person's
      // reading is applied: one clear match is used and named back; none or several returns the list to ask from.
      const asked = typeof args.providerName === "string" ? args.providerName.trim() : "";
      let chosen: string | undefined;
      if (asked) {
        const names: string[] = (await db.select({ name: providers.name }).from(providers)).map((p: any) => p.name).sort();
        const match = asked.length > MAX_PROVIDER_NAME_CHARS ? { kind: "none" as const } : resolveProvider(asked, names);
        if (match.kind !== "one") {
          const result = {
            slots: [] as Slot[],
            providers: names.slice(0, MAX_PROVIDERS_LISTED),
            note: match.kind === "many" ? "More than one provider matched that name." : "No provider matched that name.",
          };
          await log(callId, "check_availability", args, result, true);
          return { result };
        }
        chosen = match.name;
      }
      const rows = await db.select({
        id: appointmentSlots.id, providerId: providers.id, providerName: providers.name,
        startsAt: appointmentSlots.startsAt, status: appointmentSlots.status,
      }).from(appointmentSlots).innerJoin(providers, eq(appointmentSlots.providerId, providers.id))
        .where(eq(appointmentSlots.status, "open"));
      const nowMs = now().getTime();
      const slots: Slot[] = rows
        // Never offer a slot whose time has already passed: a stale past-dated
        // open slot is out of service, not availability.
        .filter((r: any) => new Date(r.startsAt).getTime() >= nowMs)
        .filter((r: any) => chosen === undefined || r.providerName === chosen)
        // Only clinic hours: a slot outside them (an old one a cancel reopened) is never offered.
        .filter((r: any) => inClinicHours(new Date(r.startsAt)))
        // The caller's date is a clinic date: Eastern, not UTC.
        .filter((r: any) => !args.date || localDate(new Date(r.startsAt)) === args.date)
        // startsAt stays the stored UTC instant; startsAtLocal is the same instant in clinic time, which the agent reads.
        .map((r: any) => {
          const at = new Date(r.startsAt);
          // For a caller in another zone (the browser says where), the same slot in their time, ready to say once.
          const theirs = forCaller(at, callerTimeZone);
          return { ...r, startsAt: at.toISOString(), startsAtLocal: toLocalIso(at), ...(theirs ? { forCaller: theirs } : {}) };
        })
        .sort((a: Slot, b: Slot) => a.startsAt.localeCompare(b.startsAt))
        .slice(0, MAX_SLOTS_OFFERED);
      const result = chosen === undefined ? { slots } : { slots, provider: chosen };
      await log(callId, "check_availability", args, result, true);
      return { result };
    },
    // The name comes through speech-to-text and is rarely spelled right, while
    // the date of birth reliably is. So the DOB is the exact key and the name
    // only has to be close to one on file for that DOB.
    async verifyPatient(callId: string, args: { name: string; dob: string }): Promise<Out<{ verified: boolean; patientId?: string; patientName?: string; phoneLast4?: string }>> {
      // A retired persona's row may still be waiting for its Open Dental clean-up. It never verifies.
      const candidates = (await db.select().from(patients).where(eq(patients.dob, args.dob))).filter((p: any) => !isRetiredPersona(p.name, p.dob));
      const close = candidates
        .map((p: any) => ({ p, sim: nameSimilarity(args.name ?? "", p.name) }))
        .filter((c: any) => c.sim >= NAME_MATCH_THRESHOLD)
        .sort((a: any, b: any) => b.sim - a.sim);
      // A misheard name can sit close to two files with the same birth date (Lopes and Lopez). Then only an exact match
      // picks one; otherwise verify fails, and the agent asks the caller to spell their name.
      const best = close.length === 1 || close[0]?.sim === 1 ? close[0] : undefined;
      // The demo's made-up phone on file, looked up by the matched patient. Only the last four digits leave the service.
      const last4 = best ? personaPhoneLast4(best.p.name, best.p.dob) : undefined;
      const result = best
        ? { verified: true, patientId: best.p.id, patientName: best.p.name, ...(last4 ? { phoneLast4: last4 } : {}) }
        : { verified: false };
      await log(callId, "verify_patient", args, result, true);
      return { result };
    },
    async bookAppointment(callId: string, args: { patientId: string; slotId: string }): Promise<Out<Change>> {
      return change(callId, "book_appointment", args, async (verified) => {
        if (args.patientId.toLowerCase() !== verified) return { ok: false, error: "not_owner" };
        if (useOpenDental) return viaWriter((w) => w.bookAppointment(callId, args.patientId, args.slotId));
        return db.transaction(async (tx: any) => {
          const [claimed] = await tx.update(appointmentSlots)
            .set({ status: "booked" })
            .where(and(eq(appointmentSlots.id, args.slotId), eq(appointmentSlots.status, "open")))
            .returning();
          if (!claimed) return { ok: false };
          const [appt] = await tx.insert(appointments)
            .values({ slotId: args.slotId, patientId: args.patientId }).returning();
          return { ok: true, appointmentId: appt.id };
        });
      }, [args.patientId, args.slotId]);
    },
    async cancelAppointment(callId: string, args: { appointmentId: string }): Promise<Out<Change>> {
      if (useOpenDental) {
        return change(callId, "cancel_appointment", args, (verified) => viaWriter((w) => w.cancelAppointment(callId, aptNumOf(args.appointmentId), verified)),
          [], APT_NUM.test(aptNumOf(args.appointmentId)));
      }
      return change(callId, "cancel_appointment", args, (verified) => db.transaction(async (tx: any) => {
        const [appt] = await tx.select().from(appointments).where(eq(appointments.id, args.appointmentId));
        if (!appt || appt.status !== "booked") return { ok: false };
        if (appt.patientId.toLowerCase() !== verified) return { ok: false, error: "not_owner" };
        await tx.update(appointments).set({ status: "cancelled" }).where(eq(appointments.id, args.appointmentId));
        await tx.update(appointmentSlots).set({ status: "open" }).where(eq(appointmentSlots.id, appt.slotId));
        return { ok: true };
      }), [args.appointmentId]);
    },
    async rescheduleAppointment(callId: string, args: { appointmentId: string; newSlotId: string }): Promise<Out<Change>> {
      if (useOpenDental) {
        return change(callId, "reschedule_appointment", args, (verified) => viaWriter((w) => w.rescheduleAppointment(callId, aptNumOf(args.appointmentId), args.newSlotId, verified)),
          [args.newSlotId], APT_NUM.test(aptNumOf(args.appointmentId)));
      }
      return change(callId, "reschedule_appointment", args, (verified) => db.transaction(async (tx: any) => {
        const [appt] = await tx.select().from(appointments).where(eq(appointments.id, args.appointmentId));
        if (!appt || appt.status !== "booked") return { ok: false };
        if (appt.patientId.toLowerCase() !== verified) return { ok: false, error: "not_owner" };
        const [claimed] = await tx.update(appointmentSlots)
          .set({ status: "booked" })
          .where(and(eq(appointmentSlots.id, args.newSlotId), eq(appointmentSlots.status, "open")))
          .returning();
        if (!claimed) return { ok: false };
        await tx.update(appointmentSlots).set({ status: "open" }).where(eq(appointmentSlots.id, appt.slotId));
        await tx.update(appointments).set({ slotId: args.newSlotId }).where(eq(appointments.id, args.appointmentId));
        return { ok: true };
      }), [args.appointmentId, args.newSlotId]);
    },
  };
}
export type ClinicService = ReturnType<typeof makeClinicService>;

/**
 * Withdraws a retired demo patient from Open Dental through the writer (see retirePatient there), for setup. Env keys only,
 * never in local mode. ok: false when the writer is not usable or Open Dental could not settle it: the caller keeps its rows.
 */
export async function retireOpenDentalPatient(
  db: DB | any,
  patientId: string,
  odPatNums: number[],
  apts: { aptNum: number; odTag: string | null; odPatNum: number | null }[],
  opts: { writer?: OpenDentalWriter; now?: () => Date } = {},
): Promise<{ ok: true; freed: number[] } | { ok: false }> {
  try {
    if (isLocalMode()) return { ok: false };
    const writer = opts.writer ?? createOpenDentalWriter({ db, keys: await resolveWriterOdKeys(), now: opts.now, dailyCap: clinicBackendSettings().dailyCap });
    return await writer.retirePatient(patientId, odPatNums, apts);
  } catch {
    return { ok: false };
  }
}
