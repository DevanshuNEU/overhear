// The local copy's provider list: when to read it, and which list a call's verdict may use.
// The list comes from Open Dental's providers through the same reader (and so the same 5 s gate) as the appointment reads. It
// is kept by src/schedule/providers-store.ts. Holds ids and names of the practice's doctors; never logs them. Nothing throws.
import type { ScheduleProviders } from "@/report/schema";
import type { ScheduleReader } from "@/schedule/reader";
import { providersResultFrom, MAX_SETTLED_ATTEMPTS, MIN_READ_GAP_MS, PROVIDERS_TTL_MS } from "@/schedule/read-helpers";
import { nextStored, type ProvidersStore, type StoredProviders } from "@/schedule/providers-store";

/** The list the engine is given when it has to use the newest one: the last read, else the last good list kept past a failure. */
export const latestProviders = (p: StoredProviders): ScheduleProviders => (p.result.status === "read" ? p.result : (p.good ?? p.result));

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

/** The stored list now. A store that cannot be read counts as "never read". */
export async function loadStored(store: ProvidersStore): Promise<StoredProviders | null> {
  try {
    return await store.load();
  } catch {
    return null;
  }
}

/**
 * Reads the provider list once through `reader` when `wanted` and one is due, and stores it. At most one read. A failed read or
 * a failed save is not the caller's problem: the appointment reads go on. Returns whether a read was made.
 */
export async function refreshProviders(store: ProvidersStore, reader: ScheduleReader, wanted: boolean, nowMs: () => number): Promise<boolean> {
  try {
    if (!wanted) return false;
    const prev = await loadStored(store);
    if (!providersDue(prev, nowMs())) return false;
    const result = await providersResultFrom(reader);
    await store.save(nextStored(prev, result, nowMs()));
    return true;
  } catch {
    return false;
  }
}

/**
 * The list a call may use, given when it settled (null while it is unsettled).
 * - Unsettled: the newest list, whatever it is.
 * - Settled, and the newest read was made at or before the settle time: that read. A failure then means could_not_read, unless a
 *   good list was known by then.
 * - Settled, and the newest read came later: the good list if it was already known at settle time, else nothing. Nothing means
 *   undefined: rule 14a does not apply, and a verdict that settled does not change because a list arrived afterwards.
 */
export function providersAsOf(p: StoredProviders | null, settledAtMs: number | null): ScheduleProviders | undefined {
  if (p === null) return undefined;
  if (settledAtMs === null || p.readAtMs <= settledAtMs) return latestProviders(p);
  return p.good !== undefined && p.goodAtMs !== undefined && p.goodAtMs <= settledAtMs ? p.good : undefined;
}

/** What the list contributes to a call's signature while the call is unsettled: which list, and since when it has been known. */
export function providersStamp(p: StoredProviders | null): string {
  if (p === null) return "-";
  const list = latestProviders(p);
  return `${list.status}.${list.status === "read" ? (p.goodAtMs ?? p.readAtMs) : p.readAtMs}`;
}
