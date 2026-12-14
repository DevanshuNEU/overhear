// The local copy's side of the schedule recheck: the pull store's report, a reader built from the saved Open Dental keys, the doctor
// list the tick last read (none yet: the answer carries no doctor name) and a throttle of its own, apart from the hosted
// copy's. The look itself is src/callbacks/recheck-run.ts. Server side, local mode only.
import { keptAnswer, newThrottleState, recheckThrottled, type RecheckResult, type ThrottleState } from "@/callbacks/recheck-run";
import { getOutcome } from "@/pull/pull";
import type { CallReport } from "@/report/schema";
import { createOpenDentalReader, type OpenDentalReaderOptions } from "@/schedule/opendental/client";
import type { OpenDentalKeys } from "@/schedule/opendental/keys";
import { readOpenDentalKeysStamp } from "@/schedule/opendental/keys";
import { loadProviders } from "@/schedule/providers-store";
import type { ScheduleProviders } from "@/report/schema";

const g = globalThis as typeof globalThis & { __overhearLocalRechecks?: ThrottleState };
/** The cache now in use. A caller that reads keys first holds this object and hands it to recheckLocal, so a reset in between
 * (Disconnect, new keys) leaves its answer in the discarded object. */
export const localRecheckState = (): ThrottleState => state();
const state = () => (g.__overhearLocalRechecks ??= newThrottleState());

/** The kept answer for a row of a pulled call (under 30 s old), or undefined. Reads no keys. */
export function keptLocalRecheck(callId: string, key: string, now: number = Date.now()): RecheckResult | undefined {
  return keptAnswer(state(), callId, key, now);
}

/** Forgets every kept answer. The keys going away calls it, so an old "found" is never served after Disconnect. */
export function resetLocalRechecks(): void {
  g.__overhearLocalRechecks = undefined;
}

let readerTuning: Partial<OpenDentalReaderOptions> = {};
/** Pacing and retries for the reader, so a test never waits. Pass nothing to go back to the defaults. For tests. */
export function tuneLocalReaderForTests(options: Partial<OpenDentalReaderOptions> = {}): void {
  readerTuning = options;
}

/** The pulled call's report, or undefined when the pull store does not hold one. */
export function pulledReport(callId: string): CallReport | undefined {
  const got = getOutcome(callId);
  return got && got.outcome.kind === "report" ? got.outcome.report : undefined;
}

/** The last good list of doctors the tick read, so a found visit can say "with Dr. X". With none, not_read: no name. Never throws. */
async function storedProviders(): Promise<ScheduleProviders> {
  try {
    const stored = await loadProviders();
    // A list kept under other keys (the keys were replaced) is not this practice's.
    return stored !== null && (stored.keysStamp ?? null) === (await readOpenDentalKeysStamp()) ? (stored.good ?? { v: 1, status: "not_read" }) : { v: 1, status: "not_read" };
  } catch {
    return { v: 1, status: "not_read" };
  }
}

/** Looks for the new visit of a row of a pulled call. Never throws. */
export function recheckLocal(callId: string, key: string, keys: OpenDentalKeys, now: () => number = Date.now, cache: ThrottleState = state()): Promise<RecheckResult> {
  return recheckThrottled(cache, callId, key, {
    now,
    report: (id) => pulledReport(id),
    reader: async () => createOpenDentalReader({ ...readerTuning, keys, gateName: "recheck" }),
    providers: storedProviders,
    defaultTz: null,
  });
}
