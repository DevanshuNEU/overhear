// The local schedule tick: with saved keys, enrol checks for the pulled calls, then run every read that is due, with one Open Dental reader
// built from the saved keys. There is no timer. A pull poll or a load of the call list, a report page or the call-back list
// kicks it, and it runs at most one at a time and at most once every 15 seconds.
// - No saved keys (or unusable ones): nothing is enrolled and nothing is read, no network.
// - The reader's own gate spaces its GETs at least 5 s apart and retries; runDue makes one read per due check.
// - After the reads, every call that has checks is judged again (rejudge.ts): its verdict follows what the clinic's schedule showed.
// - kickScheduleTick is fire-and-forget: it never blocks and never throws into the page that called it.
import { isRemoving, mayWrite, removalEpoch } from "@/local-store/removal-epoch";
import { isLocalMode } from "@/pull/local";
import { pulledChecking, pulledReports, pulledSettled } from "@/pull/pull";
import type { CallReport } from "@/report/schema";
import { createOpenDentalReader, forgetAllGates } from "@/schedule/opendental/client";
import { readOpenDentalKeys, readOpenDentalKeysStamp, type OpenDentalKeys } from "@/schedule/opendental/keys";
import { isPublishedTestKeys } from "@/schedule/opendental/test-keys";
import { localProvidersStore, type ProvidersStore } from "@/schedule/providers-store";
import type { ScheduleReader } from "@/schedule/reader";
import { runDue, type RunSummary } from "@/schedule/run-due";
import { localCheckStore, type CheckStore } from "@/schedule/store";
import type { ScheduleProviders } from "@/report/schema";
import { latestProviders, loadStored, refreshProviders, resetProvidersAttemptsForTests } from "./providers";
import { enrollChecks, type EnrollResult } from "./enroll";
import { heldForReset, isChecking, rejudgeChecked, type JudgeCall } from "./rejudge";
import { laterRecordsFor, waitingOnLater } from "./reset";

/** The least time between the starts of two ticks. */
export const MIN_TICK_GAP_MS = 15_000;

export type TickDeps = {
  store?: CheckStore;
  /** Where the practice's providers are kept. Default: the local store. */
  providers?: ProvidersStore;
  /** The stamp of the stored keys (see readOpenDentalKeysStamp). The provider list is kept for these keys only. */
  keysStamp?: () => Promise<string | null>;
  reports?: () => CallReport[];
  keys?: () => Promise<OpenDentalKeys>;
  reader?: (keys: OpenDentalKeys) => ScheduleReader;
  now?: () => number;
  /** Judges a pulled call again with its checks' reads. The default is the pull store's second pass. */
  judge?: JudgeCall;
};

export type TickResult = { ran: false; why: "busy" | "too_soon"; inMs: number } | { ran: true; enrolled: EnrollResult; reads: RunSummary | null };

type TickState = { running: boolean; lastStartMs: number | null; timer: ReturnType<typeof setTimeout> | null; inflight: Promise<unknown> | null };
const KEY = Symbol.for("overhear.localScheduleTick");
const state = (): TickState => {
  const g = globalThis as unknown as Record<symbol, TickState | undefined>;
  return (g[KEY] ??= { running: false, lastStartMs: null, timer: null, inflight: null });
};

/** Forgets when the last tick ran. For tests. */
export function resetTickForTests(): void {
  const s = state();
  s.running = false;
  s.lastStartMs = null;
  s.inflight = null;
  resetProvidersAttemptsForTests();
  if (s.timer !== null) clearTimeout(s.timer);
  s.timer = null;
}

/**
 * Drops a waiting kick and the last provider attempt. Used when everything Overhear saved is removed. It leaves `running` and
 * `inflight` alone: a tick that is running is still running, and nothing may start a second one beside it.
 */
export function forgetTickState(): void {
  const s = state();
  resetProvidersAttemptsForTests();
  if (s.timer !== null) clearTimeout(s.timer);
  s.timer = null;
}

/** Resolves when no tick is running. */
export async function whenTickIdle(): Promise<void> {
  await state().inflight;
}

/**
 * The stores as this tick may use them: a save that comes after a removal of everything Overhear saved
 * (src/local-store/removal-epoch.ts) is dropped, so a tick that was reading when the removal ran cannot write anything back.
 */
function whileNotRemoved(epoch: number, store: CheckStore, providers: ProvidersStore): { store: CheckStore; providers: ProvidersStore } {
  const live = () => mayWrite(epoch);
  return {
    store: { list: () => store.list(), save: async (file) => (live() ? store.save(file) : undefined) },
    providers: { load: () => providers.load(), save: async (entry) => (live() ? providers.save(entry) : undefined) },
  };
}

/** The checks that are still being checked, by call id and seq. A store that cannot be listed counts as none. */
async function checkingNow(store: CheckStore): Promise<Set<string>> {
  try {
    return new Set((await store.list()).checks.filter(isChecking).map((c) => `${c.callId}-${c.forSeq}`));
  } catch {
    return new Set();
  }
}

/**
 * Gives each check that has just stopped being checked (it was being checked before the reads, and is not now) a copy of the
 * provider list the tick held, once. From then on its call is judged with that copy and never with the stored list. A check that
 * already stopped before, or has a copy, is left alone. A save that fails leaves the check without a copy: rule 14a then does not
 * apply to its call, which is the safe side of "unknown".
 */
async function freezeProviders(store: CheckStore, before: Set<string>, list: ScheduleProviders | undefined): Promise<void> {
  if (list === undefined) return;
  try {
    for (const c of (await store.list()).checks) {
      if (!before.has(`${c.callId}-${c.forSeq}`) || isChecking(c) || c.providersAtSettle !== undefined) continue;
      await store.save({ ...c, providersAtSettle: list }).catch(() => undefined);
    }
  } catch {
    // A store that cannot be listed freezes nothing.
  }
}

/**
 * Gives each shared-test-database check that is held for it (stopped, no copy yet) the bookings made after its call that the store
 * holds at this moment, once, as soon as no newer call's booking is still waiting for its first read. A check that stopped before the
 * newer booking was read stays held, and its call stays Checking, until then, so it never reads Failed first. From then on its call
 * is judged with that copy and never with a fresh look: a booking that shows up later changes nothing. A save that fails leaves the
 * check held, and the next tick tries again; a call whose checks stay held keeps reading Checking, never Failed. With no keys saved
 * (`waitForLater` false) nothing can be read, so no later booking will ever be waited for: the copy is frozen from what is stored.
 */
async function freezeReset(store: CheckStore, waitForLater = true): Promise<void> {
  try {
    const all = (await store.list()).checks;
    for (const c of all) {
      if (!heldForReset(c) || (waitForLater && waitingOnLater(c, all))) continue;
      await store.save({ ...c, resetAtSettle: { records: laterRecordsFor(c, all) } }).catch(() => undefined);
    }
  } catch {
    // A store that cannot be listed freezes nothing.
  }
}

/** One tick. Nothing in it throws; a failed read or save is in the summary. */
export async function scheduleTick(deps: TickDeps = {}): Promise<TickResult> {
  const now = deps.now ?? Date.now;
  const s = state();
  // While everything Overhear saved is being removed nothing starts: a tick would read the keys and checks still on disk.
  if (s.running || isRemoving()) return { ran: false, why: "busy", inMs: MIN_TICK_GAP_MS };
  const startedAt = now();
  if (s.lastStartMs !== null && startedAt - s.lastStartMs < MIN_TICK_GAP_MS) return { ran: false, why: "too_soon", inMs: MIN_TICK_GAP_MS - (startedAt - s.lastStartMs) };
  s.running = true;
  s.lastStartMs = startedAt;
  let finished: () => void = () => undefined;
  s.inflight = new Promise<void>((r) => (finished = r));
  // This tick does what a waiting one would have done.
  if (s.timer !== null) clearTimeout(s.timer);
  s.timer = null;
  const epoch = removalEpoch();
  try {
    const guarded = whileNotRemoved(epoch, deps.store ?? localCheckStore, deps.providers ?? localProvidersStore);
    const store = guarded.store;
    // Without saved keys nothing can be read, so nothing is enrolled either: no files for a clinic that has not connected.
    let keys: OpenDentalKeys;
    try {
      keys = await (deps.keys ?? (() => readOpenDentalKeys()))();
    } catch {
      // No saved keys: nothing can be read, so a call still "Checking" is judged from the checks on disk and reads Couldn't check (not connected).
      // A check held for its reset copy is frozen first, without waiting for reads that cannot be made, so it does not read Failed later on a stale wait.
      await freezeReset(store, false);
      await rejudgeChecked(store, now(), deps.judge, { notConnected: true, waiting: [...pulledChecking()], ...(deps.providers ? { providers: guarded.providers } : {}), ...(deps.keysStamp ? { keysStamp: await deps.keysStamp() } : {}) });
      return { ran: true, enrolled: { enrolled: 0, existing: 0, skipped: 0 }, reads: null };
    }
    const unfiled = new Set<string>();
    const enrolled = await enrollChecks(store, (deps.reports ?? pulledReports)(), startedAt, { settled: pulledSettled(), unfiled });
    const reader = deps.reader ? deps.reader(keys) : createOpenDentalReader({ keys, now });
    // The practice's providers, once, before the appointment reads, and only while there is something to check. A failure here
    // never stops the appointment reads.
    const providers = guarded.providers;
    const stampNow = deps.keysStamp ?? (() => readOpenDentalKeysStamp());
    const stamp = await stampNow();
    const before = await checkingNow(store);
    await refreshProviders(providers, reader, enrolled.enrolled > 0 || before.size > 0, now, stamp, async () => (await stampNow()) === stamp);
    const held = await loadStored(providers, stamp);
    // Before each read: stop when a removal began, or when the keys changed (new keys, or none) since this tick started.
    const reads = await runDue(store, reader, now, { keysStamp: stamp, testDatabase: isPublishedTestKeys(keys), shouldStop: async () => !mayWrite(epoch) || (await stampNow()) !== stamp });
    // A booking that stopped being checked in these reads keeps the list this tick held, as its call's list from now on.
    await freezeProviders(store, before, held === null ? undefined : latestProviders(held));
    await freezeReset(store);
    // The second engine pass: each call with checks is judged again with what they read, and told whether it is still being checked.
    // `waiting`: a call this tick tried to file and could not (its save threw, or its file is corrupt) is judged as stopped, so it reads
    // Couldn't check and never stays Checking for good. A call that simply was not in this tick's snapshot (a pull settled it while the
    // tick ran) is left Checking: the next tick enrols it. The signature of such a judgment is not a settled one, so a later tick may retry.
    await rejudgeChecked(store, now(), deps.judge, { providers, keysStamp: stamp, waiting: [...pulledChecking()].filter((id) => unfiled.has(id)) });
    return { ran: true, enrolled, reads };
  } catch {
    return { ran: true, enrolled: { enrolled: 0, existing: 0, skipped: 0 }, reads: null };
  } finally {
    // A removal began while this tick ran: the pacing gates (named by the keys) were left for it, and go now it is done.
    if (!mayWrite(epoch)) forgetAllGates();
    s.running = false;
    finished();
  }
}

/**
 * Starts a tick without waiting for it. Does nothing on a hosted copy. Safe to call from a page or a route: it never throws
 * and never blocks. A kick that is refused (a tick is running, or the last one began under 15 s ago) leaves one deferred
 * kick for when the wait ends, so a pull that finishes inside the wait is still enrolled. At most one timer is pending; it
 * does not keep the process alive.
 */
export function kickScheduleTick(deps: TickDeps = {}): void {
  try {
    if (!isLocalMode()) return;
    void scheduleTick(deps)
      .then((out) => {
        if (out.ran) return;
        const s = state();
        if (s.timer !== null) return;
        s.timer = setTimeout(() => {
          s.timer = null;
          kickScheduleTick(deps);
        }, out.inMs + 50);
        s.timer.unref?.();
      })
      .catch(() => undefined);
  } catch {
    // A tick that cannot start is not the page's problem.
  }
}
