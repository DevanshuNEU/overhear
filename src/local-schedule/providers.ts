// The local copy's provider list: when to read it, and which list a call that is still being checked may use.
// The list comes from Open Dental's providers through the same reader (and so the same 5 s gate) as the appointment reads. It
// is kept by src/schedule/providers-store.ts, tied to the stored keys by a stamp. Holds ids and names of the practice's doctors;
// never logs them. Nothing throws.
// A call that has stopped being checked does not use this list at all: it uses the copy its booking took when it stopped
// (rejudge.ts). So nothing that happens to the file later (a new read, a failure, a corrupt file, new keys) can change its verdict.
import type { ScheduleProviders } from "@/report/schema";
import type { ScheduleReader } from "@/schedule/reader";
import { providersResultFrom, MAX_SETTLED_ATTEMPTS, MIN_READ_GAP_MS, PROVIDERS_TTL_MS } from "@/schedule/read-helpers";
import { nextStored, type ProvidersStore, type StoredProviders } from "@/schedule/providers-store";

/** The list the engine is given when it has to use the newest one: the last read, else the last good list kept past a failure. */
export const latestProviders = (p: StoredProviders): ScheduleProviders => (p.result.status === "read" ? p.result : (p.good ?? p.result));

/** When this process last tried to read the list, so a save that keeps failing does not turn into a read every tick. */
let lastAttempt: { stamp: string | null; at: number } | null = null;
/** Forgets the last attempt. For tests, which move their own clock. */
export function resetProvidersAttemptsForTests(): void {
  lastAttempt = null;
}

/**
 * Is a read due? Same rules as the hosted cache (read-helpers providersFor): a good or not-readable answer stands for the TTL, a
 * failure is tried again after MIN_READ_GAP_MS, and after MAX_SETTLED_ATTEMPTS failures in a row it stands for the TTL again.
 */
export function providersDue(p: StoredProviders | null, nowMs: number): boolean {
  if (p === null) return true;
  const ttl = p.result.status !== "could_not_read" || p.failures >= MAX_SETTLED_ATTEMPTS ? PROVIDERS_TTL_MS : MIN_READ_GAP_MS;
  // A stored time ahead of the clock (the clock stepped back) is read again rather than trusted.
  return nowMs < p.readAtMs || nowMs - p.readAtMs >= ttl;
}

/** The stored list for these keys. A store that cannot be read, or a file made under other keys, counts as "never read". */
export async function loadStored(store: ProvidersStore, keysStamp: string | null): Promise<StoredProviders | null> {
  try {
    const p = await store.load();
    return p !== null && (p.keysStamp ?? null) === keysStamp ? p : null;
  } catch {
    return null;
  }
}

/**
 * Reads the provider list once through `reader` when `wanted` and one is due, and stores it. At most one read. A failed read or
 * a failed save is not the caller's problem: the appointment reads go on, and a failed save is not tried again for MIN_READ_GAP_MS.
 * `stillSameKeys` is asked just before the save: when the keys were forgotten or replaced meanwhile, nothing is kept.
 */
export async function refreshProviders(store: ProvidersStore, reader: ScheduleReader, wanted: boolean, nowMs: () => number, keysStamp: string | null, stillSameKeys: () => Promise<boolean>): Promise<boolean> {
  try {
    if (!wanted) return false;
    const prev = await loadStored(store, keysStamp);
    if (!providersDue(prev, nowMs())) return false;
    const started = nowMs();
    if (lastAttempt !== null && lastAttempt.stamp === keysStamp && started >= lastAttempt.at && started - lastAttempt.at < MIN_READ_GAP_MS) return false;
    lastAttempt = { stamp: keysStamp, at: started };
    const result = await providersResultFrom(reader);
    if (!(await stillSameKeys())) return true;
    await store.save(nextStored(prev, result, nowMs(), keysStamp));
    return true;
  } catch {
    return false;
  }
}

/** What the list contributes to the signature of a call that is still being checked: which list, and since when it has been known. */
export function providersStamp(p: StoredProviders | null): string {
  if (p === null) return "-";
  const list = latestProviders(p);
  return `${list.status}.${list.status === "read" ? (p.goodAtMs ?? p.readAtMs) : p.readAtMs}`;
}
