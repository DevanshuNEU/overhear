// The second engine pass for the calls a local pull holds. After a tick has made its reads, each call that has checks is judged
// again with what its checks read: the reads become the engine's schedule input the way the hosted demo's do (the latest read's
// history is held back while a second look at "never made" is still to come), and pull.ts swaps the stored outcome.
// It also says which calls are still being checked, so the list and the report show "Checking" and no verdict yet.
//
// A call is being checked while one of its bookings has no conclusive read: its check is waiting for the settle time, waiting
// for the second sample of an absence, or retrying a first read that failed. A check that gave up (eight failed reads, or the
// visit day is over) is not being checked any more: its call reads Couldn't check, never Failed.
// Holds ids and times only, and never writes a file. Nothing here throws.
import type { EngineOptions } from "@/engine/types";
import { rejudge, type RejudgeInput } from "@/pull/pull";
import type { CheckFile } from "@/schedule/check-file";
import { readsForEngine, type StoredRead } from "@/schedule/read-helpers";
import type { CheckStore } from "@/schedule/store";

type Schedule = NonNullable<EngineOptions["schedule"]>;

/** True while the booking has no conclusive read and may still get one. */
export function isChecking(check: CheckFile): boolean {
  if (check.retry !== null) return check.retry.resume === "awaiting_settle" || check.retry.resume === "pending";
  return check.state === "awaiting_settle" || check.state === "pending";
}

/** The engine's schedule input for one call's checks: every read, history held back as the hosted demo does, as of `nowMs` or the newest read. */
export function scheduleFor(checks: CheckFile[], nowMs: number): Schedule {
  const reads: Schedule["reads"] = [];
  let asOfMs = nowMs;
  for (const check of [...checks].sort((a, b) => a.forSeq - b.forSeq)) {
    const stored: StoredRead[] = check.reads.map((item) => ({ readAtMs: item.readAtMs, item }));
    reads.push(...readsForEngine(stored, check.forSeq, check.callEndMs + check.settleMs));
    for (const r of stored) asOfMs = Math.max(asOfMs, r.readAtMs);
  }
  return { reads, asOfMs };
}

/** What the input was made from: each booking's state, how many reads it holds and whether it is retrying. */
function signatureOf(checks: CheckFile[], checking: boolean): string {
  const parts = [...checks].sort((a, b) => a.forSeq - b.forSeq).map((c) => `${c.forSeq}.${c.state}.${c.reads.length}.${c.lastReadAtMs ?? "-"}.${c.retry === null ? "-" : c.retry.attempts}`);
  return `${checking ? "c" : "d"}:${parts.join(",")}`;
}

export type JudgeCall = (callId: string, input: RejudgeInput) => Promise<unknown>;

/**
 * Judges every call that has checks again. A call whose checks have not changed since it was last judged is left alone. Returns
 * how many calls were handed to the second pass.
 */
export async function rejudgeChecked(store: CheckStore, nowMs: number, judge: JudgeCall = rejudge): Promise<number> {
  let judged = 0;
  try {
    const { checks } = await store.list();
    const byCall = new Map<string, CheckFile[]>();
    for (const c of checks) byCall.set(c.callId, [...(byCall.get(c.callId) ?? []), c]);
    for (const [callId, own] of byCall) {
      const checking = own.some(isChecking);
      try {
        await judge(callId, { schedule: scheduleFor(own, nowMs), checking, signature: signatureOf(own, checking) });
        judged += 1;
      } catch {
        // One call that cannot be judged again does not stop the others.
      }
    }
  } catch {
    // A store that cannot be listed leaves every call as it was.
  }
  return judged;
}
