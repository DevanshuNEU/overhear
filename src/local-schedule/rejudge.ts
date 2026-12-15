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
import { readOpenDentalKeysStamp } from "@/schedule/opendental/keys";
import { localProvidersStore, type ProvidersStore, type StoredProviders } from "@/schedule/providers-store";
import { readsForEngine, type StoredRead } from "@/schedule/read-helpers";
import { localCheckStore, type CheckStore } from "@/schedule/store";
import { latestProviders, loadStored, providersStamp } from "./providers";
import type { ScheduleProviders } from "@/report/schema";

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
 * When the booking stopped being checked, or null while it is still being checked: the instant of its first answer, else (it gave
 * up) the last time it moved into read_failed, else its last read.
 */
export function stoppedAtMs(check: CheckFile): number | null {
  if (isChecking(check)) return null;
  const answered = settledAtMs(check);
  if (answered !== null) return answered;
  const failedAt = [...check.history].reverse().find((h) => h.to === "read_failed")?.atMs;
  return failedAt ?? check.lastReadAtMs ?? check.createdAtMs;
}

/** True when the call has at least one booking and every one has stopped being checked. */
export const allStopped = (checks: CheckFile[]): boolean => checks.length > 0 && checks.every((c) => !isChecking(c));

/**
 * The provider list a call is judged with. Once every booking has stopped being checked, the copy taken by the booking that
 * stopped last (none when it stopped before the copy existed: rule 14a then does not apply; a check made after the copy existed that has none
 * reads as a list that was not read, so 14a is unverified). Nothing about a stopped call reads
 * the stored list, so a list read, a failed read or a lost file later never changes its verdict. While any booking is still being
 * checked, the newest stored list.
 */
export function providersForCall(checks: CheckFile[], stored: StoredProviders | null): ScheduleProviders | undefined {
  if (!allStopped(checks)) return stored === null ? undefined : latestProviders(stored);
  const last = [...checks].sort((a, b) => (stoppedAtMs(a) as number) - (stoppedAtMs(b) as number) || a.forSeq - b.forSeq).at(-1);
  if (last?.providersAtSettle === undefined && last?.providersTracked === true) {
    // The copy should exist and does not (its save failed, or no list had been read): rule 14a reads unverified, never Passed.
    return { v: 1, status: "not_read" };
  }
  return last?.providersAtSettle;
}

/**
 * The engine's schedule input for one call's checks, as of `nowMs` or the newest read it holds. A call is judged for what the
 * agent did at call time, so only the reads up to the one that settled each booking go to the engine. The morning read, the
 * rechecks and any read after them never change a verdict: a visit moved overnight, a failed morning read or a ghost found
 * later leaves Passed or Failed as it was. (A booking still waiting for its first answer has no later reads.) History is held
 * back as the hosted demo does.
 */
export function scheduleFor(checks: CheckFile[], nowMs: number, providers: StoredProviders | null = null, laterRecordIds: string[] = []): Schedule {
  const reads: Schedule["reads"] = [];
  let asOfMs = nowMs;
  for (const check of [...checks].sort((a, b) => a.forSeq - b.forSeq)) {
    const settledAt = settledAtMs(check);
    const stored: StoredRead[] = check.reads.filter((r) => settledAt === null || r.readAtMs <= settledAt).map((item) => ({ readAtMs: item.readAtMs, item }));
    reads.push(...readsForEngine(stored, check.forSeq, check.callEndMs + check.settleMs));
    for (const r of stored) asOfMs = Math.max(asOfMs, r.readAtMs);
  }
  // With no list, `providers` is left out and rule 14a does not apply.
  const list = providersForCall(checks, providers);
  return { reads, asOfMs, ...(laterRecordIds.length > 0 ? { laterRecordIds } : {}), ...(list ? { providers: list } : {}) };
}

/**
 * The record numbers of bookings made after these checks' call, as the engine's reset rule takes them: the refs of other calls'
 * checks that ended later and whose booking was seen on the schedule at some read. Open Dental counts AptNums up, so one of these
 * with a lower number than a missing record means the database was reset since (the shared test database is, without notice).
 */
export function laterRecordIdsFor(own: CheckFile[], all: CheckFile[]): string[] {
  if (own.length === 0) return [];
  const ownEnd = Math.max(...own.map((c) => c.callEndMs));
  // Numbers only compare inside one database: a booking read under other Open Dental keys says nothing about this one.
  const keysOf = (c: CheckFile) => c.readKeys ?? c.absentKeys ?? null;
  const ownKeys = new Set(own.map(keysOf));
  const ids = new Set<string>();
  for (const c of all) {
    if (c.callId === own[0].callId || c.callEndMs <= ownEnd || !ownKeys.has(keysOf(c))) continue;
    if (c.reads.some((r) => r.outcome === "found")) ids.add(c.ref);
  }
  return [...ids].sort();
}

/** What the input was made from: each booking's state, how many reads it holds and whether it is retrying. */
function signatureOf(checks: CheckFile[], checking: boolean, notConnected: boolean, providers: StoredProviders | null, later: string[] = []): string {
  const parts = [...checks].sort((a, b) => a.forSeq - b.forSeq).map((c) => `${c.forSeq}.${c.state}.${c.reads.length}.${c.lastReadAtMs ?? "-"}.${c.retry === null ? "-" : c.retry.attempts}${c.providersAtSettle !== undefined ? ".s" : ""}`);
  // The stored list counts only while the call is still being checked: after that the call has its own copy, which cannot change.
  const list = !allStopped(checks) ? `|p${providersStamp(providers)}` : "";
  // "u": judged with no check file at all. It is a stop for now, never a settled verdict (see pulledSettled in src/pull/pull.ts), so a
  // later tick still enrols the call.
  const prefix = notConnected ? "n" : checking ? "c" : checks.length === 0 ? "u" : "d";
  // A later booking that appears can turn "never made" into "reset", so the ids that reach the engine are part of the input.
  return `${prefix}:${parts.join(",")}${list}${later.length > 0 ? `|r${later.join(",")}` : ""}`;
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
  /** The stamp of the stored keys the provider list must belong to. Default: read from the keys file. */
  keysStamp?: string | null;
};

/**
 * Judges calls again. A call whose checks have not changed since it was last judged is left alone. Returns how many calls were
 * handed to the second pass. With `notConnected`, a call that has no conclusive check (or none at all) stops "Checking": it
 * reads Couldn't check, with the reason that Open Dental is not connected.
 */
export function rejudgeChecked(store: CheckStore, nowMs: number, judge: JudgeCall = rejudge, options: JudgeOptions = {}): Promise<number> {
  // One pass at a time: a pass lists the files once and then awaits each judge, so two at once could commit a snapshot that the
  // other has already moved past. A pass starts only after the one before it has ended, and lists the files then.
  const run = passes.then(() => passOnce(store, nowMs, judge, options));
  passes = run.then(() => undefined, () => undefined);
  return run;
}

let passes: Promise<void> = Promise.resolve();

async function passOnce(store: CheckStore, nowMs: number, judge: JudgeCall, options: JudgeOptions): Promise<number> {
  let judged = 0;
  try {
    const providers = await loadStored(options.providers ?? localProvidersStore, options.keysStamp !== undefined ? options.keysStamp : await readOpenDentalKeysStamp());
    const { checks } = await store.list();
    const byCall = new Map<string, CheckFile[]>();
    for (const c of checks) if (options.only === undefined || options.only.includes(c.callId)) byCall.set(c.callId, [...(byCall.get(c.callId) ?? []), c]);
    for (const id of options.waiting ?? []) if (!byCall.has(id) && (options.only === undefined || options.only.includes(id))) byCall.set(id, []);
    for (const [callId, own] of byCall) {
      const unsettled = own.length === 0 || own.some(isChecking);
      const notConnected = options.notConnected === true && unsettled;
      const checking = !options.notConnected && own.some(isChecking);
      const later = laterRecordIdsFor(own, checks);
      try {
        await judge(callId, { schedule: scheduleFor(own, nowMs, providers, later), checking, ...(notConnected ? { notConnected } : {}), signature: signatureOf(own, checking, notConnected, providers, later) });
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
