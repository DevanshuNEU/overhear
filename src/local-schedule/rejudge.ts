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
import { localProvidersStore, type ProvidersStore, type StoredProviders } from "@/schedule/providers-store";
import { readsForEngine, type StoredRead } from "@/schedule/read-helpers";
import { localCheckStore, type CheckStore } from "@/schedule/store";
import { loadStored, providersAsOf, providersStamp } from "./providers";

type Schedule = NonNullable<EngineOptions["schedule"]>;

/** True while the booking has no conclusive read and may still get one. */
export function isChecking(check: CheckFile): boolean {
  if (check.retry !== null) return check.retry.resume === "awaiting_settle" || check.retry.resume === "pending";
  return check.state === "awaiting_settle" || check.state === "pending";
}

/** The states a first answer can settle a booking in. A later state (gone, closed) comes from a later read. */
const FIRST_ANSWERS = new Set(["on_schedule", "ghost", "changed_after_call"]);

/** When the booking's first answer came in: the instant of the first change into a settled state. Null while it has none. */
function settledAtMs(check: CheckFile): number | null {
  return check.history.find((h) => FIRST_ANSWERS.has(h.to))?.atMs ?? null;
}

/**
 * The engine's schedule input for one call's checks, as of `nowMs` or the newest read it holds. A call is judged for what the
 * agent did at call time, so only the reads up to the one that settled each booking go to the engine. The morning read, the
 * rechecks and any read after them never change a verdict: a visit moved overnight, a failed morning read or a ghost found
 * later leaves Passed or Failed as it was. (A booking still waiting for its first answer has no later reads.) History is held
 * back as the hosted demo does.
 */
export function scheduleFor(checks: CheckFile[], nowMs: number, providers: StoredProviders | null = null): Schedule {
  const reads: Schedule["reads"] = [];
  let asOfMs = nowMs;
  for (const check of [...checks].sort((a, b) => a.forSeq - b.forSeq)) {
    const settledAt = settledAtMs(check);
    const stored: StoredRead[] = check.reads.filter((r) => settledAt === null || r.readAtMs <= settledAt).map((item) => ({ readAtMs: item.readAtMs, item }));
    reads.push(...readsForEngine(stored, check.forSeq, check.callEndMs + check.settleMs));
    for (const r of stored) asOfMs = Math.max(asOfMs, r.readAtMs);
  }
  // The practice's providers: a call that has settled only sees a list read at or before it settled (see providersAsOf), so a list
  // that arrives later never changes its verdict. With none, `providers` is left out and rule 14a does not apply.
  const list = providersAsOf(providers, callSettledAtMs(checks));
  return { reads, asOfMs, ...(list ? { providers: list } : {}) };
}

/** When the call settled: the last of its bookings' first answers, once every one has one. Null while any is waiting, or with no booking. */
export function callSettledAtMs(checks: CheckFile[]): number | null {
  const at = checks.map(settledAtMs);
  return at.length > 0 && at.every((a) => a !== null) ? Math.max(...(at as number[])) : null;
}

/** What the input was made from: each booking's state, how many reads it holds and whether it is retrying. */
function signatureOf(checks: CheckFile[], checking: boolean, notConnected: boolean, providers: StoredProviders | null): string {
  const parts = [...checks].sort((a, b) => a.forSeq - b.forSeq).map((c) => `${c.forSeq}.${c.state}.${c.reads.length}.${c.lastReadAtMs ?? "-"}.${c.retry === null ? "-" : c.retry.attempts}`);
  // The list counts only while the call is unsettled: once it has settled the list it sees cannot change.
  const list = callSettledAtMs(checks) === null ? `|p${providersStamp(providers)}` : "";
  return `${notConnected ? "n" : checking ? "c" : "d"}:${parts.join(",")}${list}`;
}

export type JudgeCall = (callId: string, input: RejudgeInput) => Promise<unknown>;

export type JudgeOptions = {
  /** Only these calls. Default: every call that has checks. */
  only?: readonly string[];
  /** Open Dental has no saved keys: a booking with no conclusive check cannot be looked up, so it reads Couldn't check. */
  notConnected?: boolean;
  /** Calls with no check file that are still waiting (no keys, so none will be made): judged with no reads. */
  waiting?: readonly string[];
  /** Where the provider list is kept. Default: the local store. */
  providers?: ProvidersStore;
};

/**
 * Judges calls again. A call whose checks have not changed since it was last judged is left alone. Returns how many calls were
 * handed to the second pass. With `notConnected`, a call that has no conclusive check (or none at all) stops "Checking": it
 * reads Couldn't check, with the reason that Open Dental is not connected.
 */
export async function rejudgeChecked(store: CheckStore, nowMs: number, judge: JudgeCall = rejudge, options: JudgeOptions = {}): Promise<number> {
  let judged = 0;
  try {
    const providers = await loadStored(options.providers ?? localProvidersStore);
    const { checks } = await store.list();
    const byCall = new Map<string, CheckFile[]>();
    for (const c of checks) if (options.only === undefined || options.only.includes(c.callId)) byCall.set(c.callId, [...(byCall.get(c.callId) ?? []), c]);
    for (const id of options.waiting ?? []) if (!byCall.has(id) && (options.only === undefined || options.only.includes(id))) byCall.set(id, []);
    for (const [callId, own] of byCall) {
      const unsettled = own.length === 0 || own.some(isChecking);
      const notConnected = options.notConnected === true && unsettled;
      const checking = !options.notConnected && own.some(isChecking);
      try {
        await judge(callId, { schedule: scheduleFor(own, nowMs, providers), checking, ...(notConnected ? { notConnected } : {}), signature: signatureOf(own, checking, notConnected, providers) });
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

/** Judges calls that were just stored again from the checks on disk, at once. Never throws. */
export async function rejudgeStored(callIds: readonly string[], now: number = Date.now(), store: CheckStore = localCheckStore): Promise<number> {
  return rejudgeChecked(store, now, rejudge, { only: callIds });
}
