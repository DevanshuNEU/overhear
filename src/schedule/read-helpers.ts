// Pure helpers the hosted demo and the local schedule checks share: when a call ended, what a read says, which
// provider list to trust, and whether a read's clock is the practice's. No database, no app code.
// Moved out of src/demo-call/schedule.ts; that file re-exports the names it used to define. The one change: the in-flight
// map is cleared by storing undefined, because this folder may not contain the verb a Map uses to remove a key.
import { isOdTimeError, offsetAgrees, parseOdTime, practiceOffsetAt } from "@/engine/schedule-time";
import { readsNeeded } from "@/engine/schedule-refs";
import type { Evidence, Policy, ScheduleProviders } from "@/report/schema";
import type { ScheduleReader } from "./reader";
import type { ScheduleReadEvidence } from "./to-evidence";
import type { CouldNotReadReason, ScheduleRead } from "./types";

/** A reader the hosted demo can use: the by-id read, and optionally the history of one record (the Open Dental reader has it). */
export type HostedScheduleReader = ScheduleReader;

/**
 * Open Dental's wall clock on the public test database: the zone the clinic writer writes in (OD_WALL_TZ there). Copied, not
 * imported, because only the service may import the writer (src/clinic/boundaries.test.ts). A test keeps the two equal.
 */
export const OD_WALL_TZ = "America/Los_Angeles";

/** The least time between two reads of one ref. */
export const MIN_READ_GAP_MS = 30_000;
/** Settled reads of one ref, failures included. What the last one says stands. */
export const MAX_SETTLED_ATTEMPTS = 3;

/**
 * The bookings of a call that a check can be made for, and when the call ended. A check is made only for a booking whose end is
 * known: without it there is no settle time. Enrolment and the pull's Checking state both use this, so a call is "Checking" only
 * when a check will really be made for it.
 */
export function checkPlan(ev: Evidence, policy: Policy): { needed: { forSeq: number; ref: string }[]; end: number | null } {
  return { needed: policy.schedule === undefined ? [] : readsNeeded(ev, policy), end: callEndMs(ev) };
}
/** True when a check will be made for at least one booking of the plan. */
export const hasCheckableBooking = (plan: ReturnType<typeof checkPlan>): boolean => plan.needed.length > 0 && plan.end !== null;

/** When the call ended, epoch ms, as the engine counts it: the start plus the duration. Null when either is missing. */
export function callEndMs(ev: Evidence): number | null {
  const length = ev.callFields.duration_ms;
  return ev.callStartMs !== null && typeof length === "number" && Number.isFinite(length) && length >= 0 ? ev.callStartMs + length : null;
}

/** An absent read whose history was read and shows no event at all: the one read that can stand as "never made". */
export const neverMade = (it: ScheduleReadEvidence): boolean => it.outcome === "absent" && it.history.status === "read" && it.history.events === 0 && it.history.deletedAtMs === null;
/** A read that tells us little and is worth another go: it failed, or the record was absent and its history is not in. */
export const unsure = (it: ScheduleReadEvidence): boolean => it.outcome === "could_not_read" || (it.outcome === "absent" && it.history.status !== "read");

/** How long a provider list read stays good. Doctors change rarely, and the page polls often. */
export const PROVIDERS_TTL_MS = 5 * 60_000;

type ProvidersEntry = {
  at: number;
  /** What the last attempt gave. */
  result: ScheduleProviders;
  /** The last list that was read, kept when a refresh fails: the doctors' names do not go stale in minutes. */
  good: ScheduleProviders | undefined;
  /** Failed attempts in a row. */
  failures: number;
};
/** One entry per source, for the whole process. The demo has one practice. */
const providersCache = new Map<string, ProvidersEntry>();

/** Forgets the cached provider lists. For tests, which move their own clock. */
export function resetProvidersCacheForTests(): void {
  providersCache.clear();
  providersInFlight.clear();
}

const providersOf = (e: ProvidersEntry): ScheduleProviders => (e.result.status === "read" ? e.result : (e.good ?? e.result));

/**
 * The practice's providers for the engine: the cached list while it is fresh, else one read through the reader. A failed read
 * is tried again after MIN_READ_GAP_MS, up to MAX_SETTLED_ATTEMPTS in a row, and then stands for a cache time; while it is still to
 * be tried again, retry is true so the page asks again. A refresh that fails after a good read keeps the good list. A reader that
 * cannot list providers gives not_read. Never throws.
 */
type ProvidersAnswer = { providers: ScheduleProviders; retry: boolean };
/** The read in flight per source: a poll that arrives meanwhile waits for it instead of starting another. */
const providersInFlight = new Map<string, Promise<ProvidersAnswer> | undefined>();

export async function providersFor(reader: Promise<HostedScheduleReader>, key: string, now: number): Promise<ProvidersAnswer> {
  const cached = providersCache.get(key);
  if (cached !== undefined) {
    const ttl = cached.result.status !== "could_not_read" || cached.failures >= MAX_SETTLED_ATTEMPTS ? PROVIDERS_TTL_MS : MIN_READ_GAP_MS;
    if (now - cached.at < ttl) return { providers: providersOf(cached), retry: cached.result.status === "could_not_read" && cached.failures < MAX_SETTLED_ATTEMPTS && cached.good === undefined };
  }
  const running = providersInFlight.get(key);
  if (running !== undefined) return running;
  const started = readProvidersOnce(reader, key, now).finally(() => providersInFlight.set(key, undefined));
  providersInFlight.set(key, started);
  return started;
}

/** One read of the provider list through a reader, as the engine takes it. A reader that cannot list gives not_read. Never throws. */
export async function providersResultFrom(reader: Promise<HostedScheduleReader> | HostedScheduleReader): Promise<ScheduleProviders> {
  const fail = (reason: CouldNotReadReason): ScheduleProviders => ({ v: 1, status: "could_not_read", reason });
  try {
    const r = await reader;
    if (r.readProviders === undefined) return { v: 1, status: "not_read" };
    const read = await r.readProviders();
    return read.outcome === "read" ? { v: 1, status: "read", list: read.providers.map((p) => ({ id: p.id, names: [...p.names] })) } : fail(read.reason);
  } catch {
    return fail("network");
  }
}

async function readProvidersOnce(reader: Promise<HostedScheduleReader>, key: string, now: number): Promise<ProvidersAnswer> {
  const result = await providersResultFrom(reader);
  // The entry as it stands now, not as it stood when this read began: a good list stored meanwhile is never erased by a failure.
  const prev = providersCache.get(key);
  const failures = result.status === "could_not_read" ? (prev?.failures ?? 0) + 1 : 0;
  const entry: ProvidersEntry = { at: now, result, good: result.status === "read" ? result : prev?.good, failures };
  providersCache.set(key, entry);
  return { providers: providersOf(entry), retry: result.status === "could_not_read" && failures < MAX_SETTLED_ATTEMPTS && entry.good === undefined };
}

/** offset_verified for the writer's own wall-clock zone, and for a found row only when its offset is that zone's offset at its start. */
export function clockFor(read: ScheduleRead, practiceTz: string): ScheduleReadEvidence["clock"] {
  if (practiceTz !== OD_WALL_TZ) return "offset_unverified";
  if (read.outcome !== "found") return "offset_verified";
  if (read.startLocal === null || read.startOffsetMinutes === null) return "offset_unverified";
  const abs = Math.abs(read.startOffsetMinutes);
  const text = `${read.startLocal} ${read.startOffsetMinutes < 0 ? "-" : "+"}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
  const od = parseOdTime(text);
  return !isOdTimeError(od) && offsetAgrees(practiceTz, od).agrees ? "offset_verified" : "offset_unverified";
}

/**
 * The clock rule for a real clinic's reads (local mode). Open Dental formats a time with the offset of the machine doing the
 * formatting, which need not be the office, so a read's clock is offset_verified only when the row it came from carried a
 * serverDateTime and that stamp's own offset is the practice zone's offset at that instant. A read with no row (absent,
 * could not be read), or a row with no server stamp, is offset_unverified. With an unverified clock the engine never calls a
 * booking Failed on a time alone: a different start, or a removal stamp near the call's end, reads Couldn't check.
 */
export function serverClockFor(read: ScheduleRead, practiceTz: string): ScheduleReadEvidence["clock"] {
  if (read.outcome !== "found") return "offset_unverified";
  if (read.serverTimeMs === null || read.serverOffsetMinutes === undefined || read.serverOffsetMinutes === null) return "offset_unverified";
  return practiceOffsetAt(practiceTz, read.serverTimeMs) === read.serverOffsetMinutes ? "offset_verified" : "offset_unverified";
}

/** One stored read of a ref: when it was made, and what it said. */
export type StoredRead = { readAtMs: number; item: ScheduleReadEvidence };

/**
 * Reads oldest first, in the order the engine judges them: by the time they were made, and for the same time by where they came in.
 * The engine picks "the latest read" this way (booked_on_schedule rules 9 to 16), so the read whose history is held back must be
 * the same one, even when a clock stepped back and the array is not in time order.
 */
export function inEngineOrder(reads: StoredRead[]): StoredRead[] {
  return reads.map((r, i) => ({ r, i })).sort((a, b) => a.r.readAtMs - b.r.readAtMs || a.i - b.i).map((x) => x.r);
}

/** Does an earlier settled read say "never made" too, a gap before the latest? */
export function corroborated(settled: StoredRead[]): boolean {
  const ordered = inEngineOrder(settled);
  const latest = ordered.at(-1);
  return latest !== undefined && neverMade(latest.item) && ordered.slice(0, -1).some((r) => neverMade(r.item) && latest.readAtMs - r.readAtMs >= MIN_READ_GAP_MS);
}

/**
 * The reads of one booking as the engine gets them. One look at "never made" is not enough for a public Failed: until a second
 * settled read, a gap later, agrees, the latest read's history is held back and the engine says it could not check.
 * `stored` is every read of the ref, oldest first; `dueAt` is the call's end plus the settle time.
 */
export function readsForEngine(stored: StoredRead[], forSeq: number, dueAt: number): (ScheduleReadEvidence & { forSeq: number })[] {
  const ordered = inEngineOrder(stored);
  const settled = ordered.filter((r) => r.readAtMs >= dueAt);
  const latest = ordered.at(-1);
  return ordered.map((r) => {
    const held = r === latest && r.readAtMs >= dueAt && neverMade(r.item) && !corroborated(settled);
    return { ...r.item, forSeq, ...(held ? { history: { status: "not_read" as const } } : {}) };
  });
}
