// The schedule recheck for a row the front desk marked Rebooked, on a visitor's own demo call. Hosted only, and it holds nothing
// on disk: it reads the clinic's schedule (read-only, through the Open Dental reader) and answers one of four things:
//   found       a new active visit for the patient on the call's booking, entered after the original call ended: its start and doctor
//   missing     the schedule was read and holds no such visit yet
//   read_failed the schedule could not be read; never the same as missing
//   cant_check  the server no longer keeps the call's report, this is not the Open Dental backend, or the patient on the
//               booking cannot be told. Without the patient, no visit can be told from another patient's, so none is looked for.
// The answer holds only what the row shows. Another patient's visit never leaves this file.
//
// One ask is one read of this patient's rows from today through 30 days ahead, and never more than one per row every MIN_RECHECK_MS: the last answer is kept
// for that long, and asks that arrive together share one read. Each address is also held to PER_IP asks a minute.
import { resolveOdKeys } from "@/clinic/od-keys";
import { bookedByCall, parseRowKey, patientRefFor } from "@/callbacks/patient-ref";
import { findRebooking } from "@/callbacks/recheck";
import { clinicBackendSettings } from "@/lib/env";
import { RateLimiter } from "@/lib/rate-limit";
import { createOpenDentalReader } from "@/schedule/opendental/client";
import { visitDateOf } from "@/schedule/lifecycle";
import type { ScheduleReader } from "@/schedule/reader";
import type { CallReport, ScheduleProviders } from "@/report/schema";
import { callEndMs, demoClinicProviders } from "./schedule";
import { cachedDemoReport } from "./store";

export const MIN_RECHECK_MS = 30_000;
export const WINDOW_DAYS = 30;
export const PER_IP = { limit: 30, windowMs: 60_000 };
/** A Rebooked click (used only to refuse a stale ask) older than this, or further ahead of the server's clock than the skew, is not believed. */
export const MAX_REBOOKED_AGE_MS = 24 * 60 * 60 * 1000;
export const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const MAX_TRACKED = 200;
const DEFAULT_TZ = "America/Los_Angeles";

export type RecheckResult =
  | { status: "found"; startLocal: string; provider?: string }
  | { status: "missing" }
  | { status: "read_failed" }
  | { status: "cant_check" };

export type RecheckDeps = {
  now?: () => number;
  report?: (callId: string) => CallReport | undefined;
  backend?: "local" | "opendental";
  reader?: () => Promise<ScheduleReader>;
  /** The demo clinic's doctors; default the demo clinic's own table. */
  providers?: () => Promise<ScheduleProviders>;
};

const limiter = new RateLimiter();
type Last = { at: number; result: RecheckResult };
const g = globalThis as typeof globalThis & { __overhearRechecks?: { last: Map<string, Last>; inflight: Map<string, Promise<RecheckResult>> } };
const state = () => (g.__overhearRechecks ??= { last: new Map(), inflight: new Map() });

/** Forgets every kept answer and count. For tests. */
export function resetRechecks(): void {
  g.__overhearRechecks = undefined;
  limiter.reset();
}

/** False when this address has asked too often. Call once per request. */
export function allowRecheck(ip: string): { allowed: true } | { allowed: false; retryAfter: number } {
  const r = limiter.check([{ key: `recheck:ip:${ip}`, rule: PER_IP }]);
  return r.allowed ? { allowed: true } : { allowed: false, retryAfter: Math.max(1, Math.ceil(r.retryAfterMs / 1000)) };
}

/** True for a Rebooked time the server can believe: a whole number of ms, at most a day old, and not ahead of the clock. */
export function plausibleRebookedAt(ms: unknown, now: number): ms is number {
  return typeof ms === "number" && Number.isSafeInteger(ms) && ms > 0 && now - ms <= MAX_REBOOKED_AGE_MS && ms - now <= MAX_CLOCK_SKEW_MS;
}

const pad = (n: number) => String(n).padStart(2, "0");
function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

const CANT: RecheckResult = { status: "cant_check" };
const FAILED: RecheckResult = { status: "read_failed" };

/**
 * Looks for the new visit. `key` is the row's key and must belong to `callId`. Only for a call id that passed the cookie check.
 * Never throws.
 */
export function recheckRebooking(callId: string, key: string, rebookedAtMs: number, deps: RecheckDeps = {}): Promise<RecheckResult> {
  const s = state();
  const now = (deps.now ?? Date.now)();
  const slot = `${callId}|${key}`;
  const last = s.last.get(slot);
  if (last && now - last.at < MIN_RECHECK_MS) return Promise.resolve(last.result);
  const running = s.inflight.get(slot);
  if (running) return running;
  const run = look(callId, key, deps, now).then((result) => {
    s.last.set(slot, { at: (deps.now ?? Date.now)(), result });
    for (const old of [...s.last.keys()].slice(0, Math.max(0, s.last.size - MAX_TRACKED))) s.last.delete(old);
    return result;
  });
  const done = run.finally(() => {
    if (s.inflight.get(slot) === done) s.inflight.delete(slot);
  });
  s.inflight.set(slot, done);
  return done;
}

async function look(callId: string, key: string, deps: RecheckDeps, now: number): Promise<RecheckResult> {
  try {
    if (!parseRowKey(key, callId)) return CANT;
    if ((deps.backend ?? clinicBackendSettings().backend) !== "opendental") return CANT;
    const report = (deps.report ?? ((id) => cachedDemoReport(id, now)))(callId);
    if (!report) return CANT;
    const patientRef = patientRefFor(report, key);
    if (patientRef === null) return CANT;

    // A new visit is one entered after the original call ended: the desk often books it before clicking Rebooked.
    const anchor = callEndMs(report.evidence) ?? report.evidence.callStartMs;
    if (anchor === null) return CANT;

    let reader: ScheduleReader;
    try {
      reader = await (deps.reader ?? (async () => createOpenDentalReader({ keys: await resolveOdKeys(), gateName: "recheck" })))();
    } catch {
      return FAILED;
    }
    if (reader.listRange === undefined) return CANT;
    const tz = report.policy.schedule?.practiceTz ?? DEFAULT_TZ;
    const today = visitDateOf(now, tz);
    if (today === null) return FAILED;
    const listing = await reader.listRange(today, addDays(today, WINDOW_DAYS), undefined, patientRef);
    if (listing.outcome !== "listed") return FAILED;

    const hit = findRebooking(listing.reads, patientRef, anchor, { nowMs: now, exclude: bookedByCall(report) });
    // A row that could not be read might be the new visit, so "not there yet" is not said over it.
    if (!hit) return listing.reads.some((r) => r.outcome === "could_not_read") ? FAILED : { status: "missing" };

    const providers = await (deps.providers ?? (async () => demoClinicProviders((await import("@/db/client")).db)))();
    const provider = hit.provNum !== null && providers.status === "read" ? providers.list.find((p) => p.id === String(hit.provNum))?.names[0] : undefined;
    return { status: "found", startLocal: hit.startLocal, ...(provider ? { provider } : {}) };
  } catch {
    return FAILED;
  }
}
