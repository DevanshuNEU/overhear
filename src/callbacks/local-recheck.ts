// The local copy's side of the schedule recheck: the pull store's report, a reader built from the saved Open Dental keys, no doctor
// list (local mode has no /providers read yet, so an answer carries no doctor name) and a throttle of its own, apart from the hosted
// copy's. The look itself is src/callbacks/recheck-run.ts. Server side, local mode only.
import { newThrottleState, recheckThrottled, type RecheckResult, type ThrottleState } from "@/callbacks/recheck-run";
import { getOutcome } from "@/pull/pull";
import type { CallReport } from "@/report/schema";
import { createOpenDentalReader, type OpenDentalReaderOptions } from "@/schedule/opendental/client";
import type { OpenDentalKeys } from "@/schedule/opendental/keys";

const g = globalThis as typeof globalThis & { __overhearLocalRechecks?: ThrottleState };
const state = () => (g.__overhearLocalRechecks ??= newThrottleState());

/** Forgets every kept answer. For tests. */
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

/** Looks for the new visit of a row of a pulled call. Never throws. */
export function recheckLocal(callId: string, key: string, keys: OpenDentalKeys, now: () => number = Date.now): Promise<RecheckResult> {
  return recheckThrottled(state(), callId, key, {
    now,
    report: (id) => pulledReport(id),
    reader: async () => createOpenDentalReader({ ...readerTuning, keys, gateName: "recheck" }),
    providers: "none",
    defaultTz: null,
  });
}
