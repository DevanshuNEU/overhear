// The schedule recheck for a row the front desk marked Rebooked, on a visitor's own demo call. Hosted only, and it holds nothing
// on disk: it reads the clinic's schedule (read-only, through the Open Dental reader) and answers one of four things:
//   found       a new active visit for the patient on the call's booking, entered after the original call ended: its start and doctor
//   missing     the schedule was read and holds no such visit yet
//   read_failed the schedule could not be read; never the same as missing
//   cant_check  the server no longer keeps the call's report, this is not the Open Dental backend, or the patient on the
//               booking cannot be told. Without the patient, no visit can be told from another patient's, so none is looked for.
// The answer holds only what the row shows. Another patient's visit never leaves src/callbacks/recheck-run.ts.
//
// The look itself and its per-row throttle are shared with the local copy (src/callbacks/recheck-run.ts); this file passes in the
// hosted pieces and keeps its own throttle state. Each address is also held to PER_IP asks a minute.
import { resolveOdKeys } from "@/clinic/od-keys";
import { bookedByCall } from "@/callbacks/patient-ref";
import { newThrottleState, recheckThrottled, type RecheckResult, type ThrottleState } from "@/callbacks/recheck-run";
import { clinicBackendSettings } from "@/lib/env";
import { RateLimiter } from "@/lib/rate-limit";
import { createOpenDentalReader } from "@/schedule/opendental/client";
import type { ScheduleReader } from "@/schedule/reader";
import type { CallReport, ScheduleProviders } from "@/report/schema";
import { demoClinicProviders } from "./schedule";
import { cachedDemoReport } from "./store";

export { MAX_CLOCK_SKEW_MS, MAX_REBOOKED_AGE_MS, MIN_RECHECK_MS, plausibleRebookedAt, WINDOW_DAYS, type RecheckResult } from "@/callbacks/recheck-run";

export const PER_IP = { limit: 30, windowMs: 60_000 };
const DEFAULT_TZ = "America/Los_Angeles";

export type RecheckDeps = {
  now?: () => number;
  report?: (callId: string) => CallReport | undefined;
  backend?: "local" | "opendental";
  reader?: () => Promise<ScheduleReader>;
  /** The demo clinic's doctors; default the demo clinic's own table. */
  providers?: () => Promise<ScheduleProviders>;
  /** The call ids this browser's signed cookie vouches for. Only visits those calls booked can be the new visit. */
  vouchedCallIds?: readonly string[];
};

const limiter = new RateLimiter();
const g = globalThis as typeof globalThis & { __overhearRechecks?: ThrottleState };
const state = () => (g.__overhearRechecks ??= newThrottleState());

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

/**
 * Looks for the new visit. `key` is the row's key and must belong to `callId`. Only for a call id that passed the cookie check.
 * Never throws.
 */
export function recheckRebooking(callId: string, key: string, rebookedAtMs: number, deps: RecheckDeps = {}): Promise<RecheckResult> {
  void rebookedAtMs;
  // Every visitor who calls as a persona shares its patient number, so a visit counts only when a call of this browser booked it.
  const vouched = [...new Set([callId, ...(deps.vouchedCallIds ?? [])])];
  return recheckThrottled(state(), callId, key, {
    now: deps.now ?? Date.now,
    // Not the Open Dental backend: no report is looked at, so the answer is cant_check.
    report: (id, now) => ((deps.backend ?? clinicBackendSettings().backend) !== "opendental" ? undefined : (deps.report ?? ((x) => cachedDemoReport(x, now)))(id)),
    reader: deps.reader ?? (async () => createOpenDentalReader({ keys: await resolveOdKeys(), gateName: "recheck" })),
    providers: deps.providers ?? (async () => demoClinicProviders((await import("@/db/client")).db)),
    defaultTz: DEFAULT_TZ,
    allowedVisits: (now) => {
      const reports = vouched.map((id) => (deps.report ? deps.report(id) : cachedDemoReport(id, now)));
      return { ids: reports.flatMap((r) => (r ? bookedByCall(r) : [])), complete: reports.every((r) => r !== undefined) };
    },
    // Askers vouching for different calls have different allowed lists, so they never share a kept answer.
    scope: [...vouched].sort().join(","),
  });
}
