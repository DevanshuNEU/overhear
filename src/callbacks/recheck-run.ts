// The schedule recheck both copies share: one look for the new visit of a row the front desk marked Rebooked, and the per-row
// throttle around it. Nothing here knows which copy it runs in. The hosted copy (src/demo-call/recheck.ts) and the local copy
// (src/app/api/callbacks/[id]/recheck/route.ts) each pass in what differs: where a report comes from, how a reader is made, the
// doctors table, the practice zone to fall back on and the clock. Each keeps its own ThrottleState, so the two never share an answer.
//
// One ask is one read of this patient's rows from today through WINDOW_DAYS ahead, and never more than one per row every
// MIN_RECHECK_MS: the last answer is kept for that long, and asks that arrive together share one read.
// The answer holds only what the row shows. Another patient's visit never leaves this file.
import { bookedByCall, parseRowKey, patientRefFor } from "@/callbacks/patient-ref";
import { findRebooking } from "@/callbacks/recheck";
import { visitDateOf } from "@/schedule/lifecycle";
import { callEndMs } from "@/schedule/read-helpers";
import type { ScheduleReader } from "@/schedule/reader";
import type { ScheduleRead } from "@/schedule/types";
import type { CallReport, ScheduleProviders } from "@/report/schema";

export const MIN_RECHECK_MS = 30_000;
export const WINDOW_DAYS = 30;
/** A Rebooked click (used only to refuse a stale ask) older than this, or further ahead of the server's clock than the skew, is not believed. */
export const MAX_REBOOKED_AGE_MS = 24 * 60 * 60 * 1000;
export const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const MAX_TRACKED = 200;

export type RecheckResult =
  | { status: "found"; startLocal: string; provider?: string }
  | { status: "missing" }
  | { status: "read_failed" }
  | { status: "cant_check" };

export type RunDeps = {
  now: () => number;
  /** The call's report, or undefined when this copy no longer holds it (or must not look at it). */
  report: (callId: string, now: number) => CallReport | undefined;
  /** Makes the reader. A throw is read_failed. */
  reader: () => Promise<ScheduleReader>;
  /** The clinic's doctors, or "none" when this copy has no list: the answer then carries no doctor name. */
  providers: (() => Promise<ScheduleProviders>) | "none";
  /** The practice zone to use when the report's schedule policy names none. Null: there is none, so the answer is cant_check. */
  defaultTz: string | null;
  /**
   * When set, a visit counts as the new one only if its appointment number is in this list: the bookings made by calls the
   * asker vouches for. Unset (the local copy): every visit of the patient counts, because the clinic's schedule is the clinic's own.
   */
  allowedVisits?: (now: number) => AllowedVisits;
  /**
   * Part of the throttle slot. Two askers with different allowed lists must not share an answer, so the hosted copy passes the
   * call ids its cookie vouches for. Unset: one slot per row.
   */
  scope?: string;
};

/** The allowed appointment numbers. `complete` is false when a vouched call's bookings could not be told (its report is gone). */
export type AllowedVisits = { ids: readonly string[]; complete: boolean };

type Last = { at: number; result: RecheckResult };
export type ThrottleState = { last: Map<string, Last>; inflight: Map<string, Promise<RecheckResult>> };

export const newThrottleState = (): ThrottleState => ({ last: new Map(), inflight: new Map() });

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

/** Drops every answer older than MIN_RECHECK_MS: they are used for that long and hold a visit's time and doctor. */
function prune(state: ThrottleState, now: number): void {
  for (const [k, v] of state.last) if (now - v.at >= MIN_RECHECK_MS) state.last.delete(k);
}

const slotOf = (callId: string, key: string, scope?: string) => (scope === undefined ? `${callId}|${key}` : `${callId}|${key}|${scope}`);

/** The answer kept for a row, when it is still fresh. Looks at nothing else and never starts a look. */
export function keptAnswer(state: ThrottleState, callId: string, key: string, now: number, scope?: string): RecheckResult | undefined {
  prune(state, now);
  const last = state.last.get(slotOf(callId, key, scope));
  return last && now - last.at < MIN_RECHECK_MS ? last.result : undefined;
}

/**
 * Looks for the new visit, at most once per row every MIN_RECHECK_MS. `key` is the row's key and must belong to `callId`.
 * Never throws.
 */
export function recheckThrottled(state: ThrottleState, callId: string, key: string, deps: RunDeps): Promise<RecheckResult> {
  const now = deps.now();
  const slot = slotOf(callId, key, deps.scope);
  const kept = keptAnswer(state, callId, key, now, deps.scope);
  if (kept) return Promise.resolve(kept);
  const running = state.inflight.get(slot);
  if (running) return running;
  const run = look(callId, key, deps, now).then((result) => {
    // Delete first: Map.set on a key already there keeps its old place, and the oldest place is the one evicted.
    const stored = deps.now();
    prune(state, stored);
    state.last.delete(slot);
    state.last.set(slot, { at: stored, result });
    for (const old of [...state.last.keys()].slice(0, Math.max(0, state.last.size - MAX_TRACKED))) state.last.delete(old);
    return result;
  });
  const done = run.finally(() => {
    if (state.inflight.get(slot) === done) state.inflight.delete(slot);
  });
  state.inflight.set(slot, done);
  return done;
}

async function look(callId: string, key: string, deps: RunDeps, now: number): Promise<RecheckResult> {
  try {
    if (!parseRowKey(key, callId)) return CANT;
    const report = deps.report(callId, now);
    if (!report) return CANT;
    const patientRef = patientRefFor(report, key);
    if (patientRef === null) return CANT;

    // A new visit is one entered after the original call ended: the desk often books it before clicking Rebooked.
    const anchor = callEndMs(report.evidence) ?? report.evidence.callStartMs;
    if (anchor === null) return CANT;

    let reader: ScheduleReader;
    try {
      reader = await deps.reader();
    } catch {
      return FAILED;
    }
    if (reader.listRange === undefined) return CANT;
    const tz = report.policy.schedule?.practiceTz ?? deps.defaultTz;
    if (tz === null) return CANT;
    const today = visitDateOf(now, tz);
    if (today === null) return FAILED;
    const listing = await reader.listRange(today, addDays(today, WINDOW_DAYS), undefined, patientRef);
    if (listing.outcome !== "listed") return FAILED;

    const allowed = deps.allowedVisits ? deps.allowedVisits(now) : undefined;
    const only = allowed?.ids;
    const hit = findRebooking(listing.reads, patientRef, anchor, { nowMs: now, exclude: bookedByCall(report), ...(only ? { only } : {}) });
    // A row that could not be read might be the new visit, so "not there yet" is not said over it. With an allowed list, a row
    // that names an appointment outside it cannot be the new visit, so only an unnamed row or an allowed one counts.
    const unsure = (r: ScheduleRead) => r.outcome === "could_not_read" && (only === undefined || r.recordId === null || only.includes(r.recordId));
    if (!hit && listing.reads.some(unsure)) return FAILED;
    // A vouched call whose bookings are no longer known might have made the new visit, so "not there yet" cannot be said either.
    if (!hit) return allowed && !allowed.complete ? CANT : { status: "missing" };

    const providers = deps.providers === "none" ? null : await deps.providers();
    const provider = hit.provNum !== null && providers?.status === "read" ? providers.list.find((p) => p.id === String(hit.provNum))?.names[0] : undefined;
    return { status: "found", startLocal: hit.startLocal, ...(provider ? { provider } : {}) };
  } catch {
    return FAILED;
  }
}
