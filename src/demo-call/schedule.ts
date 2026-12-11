/* eslint-disable @typescript-eslint/no-explicit-any -- `db` is the postgres-js DB in production and a PGlite DB in
 * tests; their drizzle types don't unify. Same untyped boundary as clinic/service.ts. */
// The hosted demo reads the practice schedule after a call (OVE-117), lazily, when the browser polls.
//
// When a call has ended on the Open Dental backend and its policy carries `schedule`, each booking the call made (readsNeeded)
// is read from the schedule once the booking has had time to settle: call end plus policy.schedule.settleMs. Every read is a
// row in schedule_reads, so a Railway restart loses nothing: this file keeps no state in memory. The engine then judges the
// call again with all the stored reads.
//
// Rules:
// - A ref is read only when now is past the settle time, and never more than once per 30 s (MIN_READ_GAP_MS). The test
//   database is shared and the page polls often.
// - A ref needs a read when it has none taken at or after the settle time. A settled read that failed, or found the record
//   absent with no history, is tried again, up to MAX_SETTLED_ATTEMPTS settled reads in all, then it stands.
// - A public Failed needs two samples: a read that says "never made" (absent, history read, no events) is held back from the
//   engine until a second settled read, at least 30 s later, says the same.
// - The read is by id. History is read too, but only when the record is absent (it is all the contract uses it for) and only
//   when the reader can (readHistory); otherwise history is not_read.
// - When a record is found, the practice's providers go to the engine too, so it can compare the doctor the agent named with
//   the one on the row. The hosted demo builds them from the demo clinic's own providers table (made-up names on Open Dental
//   ProvNums), NOT from GET /providers: Open Dental's test database has other people under those numbers. With providerSource
//   "reader" (a real clinic) they are read through the reader, once per PROVIDERS_TTL_MS per process (a cache, not a table),
//   tried again up to MAX_SETTLED_ATTEMPTS times if it fails, and the last good list survives a failed refresh.
// - The call is judged as of the later of now and the newest stored read, so a reader whose clock runs ahead is not dropped.
// - Nothing here throws. A read that fails is stored as a could_not_read item, and a database that fails leaves a read pending.
import { and, asc, eq } from "drizzle-orm";
import { demoOdMapping } from "@/demo/providers";
import { providers as providersTable, scheduleReads } from "@/db/schema";
import { readsNeeded } from "@/engine/schedule-refs";
import { isOdTimeError, offsetAgrees, parseOdTime } from "@/engine/schedule-time";
import type { ScheduleReadInput } from "@/engine/types";
import type { Evidence, Policy, ScheduleProviders } from "@/report/schema";
import type { ScheduleReader } from "@/schedule/reader";
import { toScheduleEvidence, type ScheduleReadEvidence } from "@/schedule/to-evidence";
import type { CouldNotReadReason, ScheduleRead } from "@/schedule/types";

/**
 * Open Dental's wall clock on the public test database: the zone the clinic writer writes in (OD_WALL_TZ there). Copied, not
 * imported, because only the service may import the writer (src/clinic/boundaries.test.ts). A test keeps the two equal.
 */
export const OD_WALL_TZ = "America/Los_Angeles";

/** The least time between two reads of one ref. */
export const MIN_READ_GAP_MS = 30_000;
/** Settled reads of one ref, failures included. What the last one says stands. */
export const MAX_SETTLED_ATTEMPTS = 3;

/** A reader the hosted demo can use: the by-id read, and optionally the history of one record (the Open Dental reader has it). */
export type HostedScheduleReader = ScheduleReader;

/** A read still to come: which ref, and how many seconds until it may be made. */
export type PendingRead = { ref: string; dueInSec: number };

export type HostedSchedule = {
  /** What to hand the engine as opts.schedule. Absent only when the policy has no schedule (or the database failed). */
  schedule?: { reads: ScheduleReadInput[]; asOfMs: number; providers?: ScheduleProviders };
  /** Refs that have no settled read yet, for the page's countdown. Empty when nothing is waiting. */
  pending: PendingRead[];
};

export type HostedScheduleOptions = {
  db: any;
  evidence: Evidence;
  policy: Policy;
  /** Epoch ms. The caller's clock, so a test can move it. */
  now: number;
  /**
   * Where the practice's providers come from, for the engine's provider check (rule 14a). The hosted demo is the default,
   * "demo_clinic": its doctors are made-up names ("Dr. Osei") that the demo clinic's own providers table maps onto Open Dental
   * ProvNums, while Open Dental's test database holds other people under those numbers. So the list is built from that table, not
   * from GET /providers, which would never fit a name the demo agent says. "reader" is for a real clinic, whose Open Dental names
   * are the names callers hear: it reads GET /providers through the reader.
   */
  providerSource?: "demo_clinic" | "reader";
  /** Makes the reader on first use. It may throw (no keys); that becomes a stored could_not_read. */
  reader: () => Promise<HostedScheduleReader>;
};

type Stored = { readAtMs: number; item: ScheduleReadEvidence };

const sec = (ms: number) => Math.max(1, Math.ceil(ms / 1000));

/** When the call ended, epoch ms, as the engine counts it: the start plus the duration. Null when either is missing. */
export function callEndMs(ev: Evidence): number | null {
  const length = ev.callFields.duration_ms;
  return ev.callStartMs !== null && typeof length === "number" && Number.isFinite(length) && length >= 0 ? ev.callStartMs + length : null;
}

/** An absent read whose history was read and shows no event at all: the one read that can stand as "never made". */
const neverMade = (it: ScheduleReadEvidence): boolean => it.outcome === "absent" && it.history.status === "read" && it.history.events === 0 && it.history.deletedAtMs === null;
/** A read that tells us little and is worth another go: it failed, or the record was absent and its history is not in. */
const unsure = (it: ScheduleReadEvidence): boolean => it.outcome === "could_not_read" || (it.outcome === "absent" && it.history.status !== "read");

/** Does an earlier settled read say "never made" too, a gap before the latest? */
function corroborated(settled: Stored[]): boolean {
  const latest = settled.at(-1);
  return latest !== undefined && neverMade(latest.item) && settled.slice(0, -1).some((r) => neverMade(r.item) && latest.readAtMs - r.readAtMs >= MIN_READ_GAP_MS);
}

/**
 * Whether a ref still wants a read, given its settled reads (taken at or after the settle time), oldest first.
 * - none yet: yes.
 * - the latest is unsure (failed, or absent with no history): yes, until MAX_SETTLED_ATTEMPTS settled reads.
 * - the latest says "never made": a public Failed needs two samples, so yes until an earlier settled read says it too.
 */
function wantsMore(settled: Stored[]): boolean {
  const latest = settled.at(-1);
  if (latest === undefined) return true;
  if (unsure(latest.item)) return settled.length < MAX_SETTLED_ATTEMPTS;
  if (neverMade(latest.item)) return !corroborated(settled) && settled.length < MAX_SETTLED_ATTEMPTS;
  return false;
}

/** Reads what is due, stores it, and answers what the engine needs and what is still waiting. Never throws. */
export async function hostedSchedule(o: HostedScheduleOptions): Promise<HostedSchedule> {
  const config = o.policy.schedule;
  if (config === undefined) return { pending: [] };
  let refs: string[] = [];
  try {
    const needed = readsNeeded(o.evidence, o.policy);
    refs = needed.map((n) => n.ref);
    const end = callEndMs(o.evidence);
    // Without an end the booking's settle time is unknown. The engine says so itself (schedule_pending), and there is nothing to wait for.
    if (needed.length === 0 || end === null) return { schedule: { reads: [], asOfMs: o.now }, pending: [] };
    const dueAt = end + config.settleMs;

    const pending: PendingRead[] = [];
    const reads: ScheduleReadInput[] = [];
    let reader: Promise<HostedScheduleReader> | undefined;
    // As of now, or of the newest read when a reader's clock runs ahead of ours: a read after asOfMs is dropped by the engine.
    let asOfMs = o.now;
    for (const { forSeq, ref } of needed) {
      let stored = await load(o.db, o.evidence.callId, ref);
      let settled = stored.filter((r) => r.readAtMs >= dueAt);
      if (wantsMore(settled)) {
        const last = stored.at(-1);
        // Not settled yet, or read too recently: wait, and say how long.
        const readableAt = Math.max(dueAt, last === undefined ? 0 : last.readAtMs + MIN_READ_GAP_MS);
        if (o.now < readableAt) {
          pending.push({ ref, dueInSec: sec(readableAt - o.now) });
        } else {
          reader ??= o.reader();
          const item = await readOnce(reader, ref, forSeq, o.now, config.practiceTz);
          await o.db.insert(scheduleReads).values({ callId: o.evidence.callId, forSeq, ref, readAt: new Date(item.readAtMs), item });
          stored = [...stored, { readAtMs: item.readAtMs, item }];
          settled = stored.filter((r) => r.readAtMs >= dueAt);
          // Another go after the gap while the answer is not conclusive and the attempts last.
          if (wantsMore(settled)) pending.push({ ref, dueInSec: sec(MIN_READ_GAP_MS) });
        }
      }
      for (const r of stored) asOfMs = Math.max(asOfMs, r.readAtMs);
      // One look at "never made" is not enough for a public Failed. Until a second agrees, its history is held back and the engine says it could not check.
      const latest = stored.at(-1);
      for (const r of stored) {
        const held = r === latest && r.readAtMs >= dueAt && neverMade(r.item) && !corroborated(settled);
        reads.push({ ...r.item, forSeq, ...(held ? { history: { status: "not_read" as const } } : {}) });
      }
    }
    // The practice's providers, once per call poll and cached per process, and only when a record was found: only then is
    // there a provider on the schedule to compare with the one the agent named.
    const foundRefs = needed.map((n) => n.ref).filter((ref) => reads.some((r) => r.ref === ref && r.outcome === "found"));
    let providers: ScheduleProviders | undefined;
    if (foundRefs.length > 0) {
      if (o.providerSource === "reader") {
        reader ??= o.reader();
        const got = await providersFor(reader, config.source, o.now);
        providers = got.providers;
        if (got.retry) for (const ref of foundRefs) pending.push({ ref, dueInSec: sec(MIN_READ_GAP_MS) });
      } else {
        providers = await demoClinicProviders(o.db);
      }
    }
    return { schedule: { reads, asOfMs, ...(providers ? { providers } : {}) }, pending };
  } catch {
    // The database failing is not the visitor's problem, and it is not the end of the wait: say a read is still to come, so the answer is not kept as final.
    return { pending: refs.map((ref) => ({ ref, dueInSec: sec(MIN_READ_GAP_MS) })) };
  }
}

/**
 * The demo clinic's doctors as the engine's provider list: one entry per Open Dental ProvNum, with every name the demo clinic
 * uses for it ("Dr. Osei" and "Dr. Torres" both sit on ProvNum 1, so they share one id). Only the id and the spoken names leave
 * here. A row not yet mapped to a ProvNum falls back to the demo mapping by name. A database that fails gives not_read, never an
 * empty list. Never throws.
 */
export async function demoClinicProviders(db: any): Promise<ScheduleProviders> {
  try {
    const rows: { name: string; odProvNum: number | null }[] = await db.select({ name: providersTable.name, odProvNum: providersTable.odProvNum }).from(providersTable);
    const byId = new Map<string, string[]>();
    for (const r of rows) {
      const num = r.odProvNum ?? demoOdMapping(r.name)?.odProvNum;
      if (num === undefined || num === null) continue;
      const names = byId.get(String(num)) ?? [];
      for (const n of spokenNames(r.name)) if (!names.includes(n)) names.push(n);
      byId.set(String(num), names);
    }
    return { v: 1, status: "read", list: [...byId].map(([id, names]) => ({ id, names })) };
  } catch {
    return { v: 1, status: "not_read" };
  }
}

/** "Dr. Amara Osei" as what a caller hears: "Dr. Osei", then "Amara Osei". A one-word name is kept as it is. */
function spokenNames(name: string): string[] {
  const words = name.replace(/^(?:dr|doctor)\.?\s+/i, "").replace(/\p{C}/gu, "").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const last = words[words.length - 1];
  return words.length === 1 ? [`Dr. ${last}`] : [`Dr. ${last}`, words.join(" ")];
}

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
const providersInFlight = new Map<string, Promise<ProvidersAnswer>>();

export async function providersFor(reader: Promise<HostedScheduleReader>, key: string, now: number): Promise<ProvidersAnswer> {
  const cached = providersCache.get(key);
  if (cached !== undefined) {
    const ttl = cached.result.status !== "could_not_read" || cached.failures >= MAX_SETTLED_ATTEMPTS ? PROVIDERS_TTL_MS : MIN_READ_GAP_MS;
    if (now - cached.at < ttl) return { providers: providersOf(cached), retry: cached.result.status === "could_not_read" && cached.failures < MAX_SETTLED_ATTEMPTS && cached.good === undefined };
  }
  const running = providersInFlight.get(key);
  if (running !== undefined) return running;
  const started = readProvidersOnce(reader, key, now).finally(() => providersInFlight.delete(key));
  providersInFlight.set(key, started);
  return started;
}

async function readProvidersOnce(reader: Promise<HostedScheduleReader>, key: string, now: number): Promise<ProvidersAnswer> {
  const fail = (reason: CouldNotReadReason): ScheduleProviders => ({ v: 1, status: "could_not_read", reason });
  let result: ScheduleProviders;
  try {
    const r = await reader;
    if (r.readProviders === undefined) {
      result = { v: 1, status: "not_read" };
    } else {
      const read = await r.readProviders();
      result = read.outcome === "read" ? { v: 1, status: "read", list: read.providers.map((p) => ({ id: p.id, names: [...p.names] })) } : fail(read.reason);
    }
  } catch {
    result = fail("network");
  }
  // The entry as it stands now, not as it stood when this read began: a good list stored meanwhile is never erased by a failure.
  const prev = providersCache.get(key);
  const failures = result.status === "could_not_read" ? (prev?.failures ?? 0) + 1 : 0;
  const entry: ProvidersEntry = { at: now, result, good: result.status === "read" ? result : prev?.good, failures };
  providersCache.set(key, entry);
  return { providers: providersOf(entry), retry: result.status === "could_not_read" && failures < MAX_SETTLED_ATTEMPTS && entry.good === undefined };
}

async function load(db: any, callId: string, ref: string): Promise<Stored[]> {
  const rows = await db.select().from(scheduleReads).where(and(eq(scheduleReads.callId, callId), eq(scheduleReads.ref, ref))).orderBy(asc(scheduleReads.readAt));
  return rows.map((r: any) => ({ readAtMs: new Date(r.readAt).getTime(), item: r.item as ScheduleReadEvidence }));
}

/**
 * One read of one ref. The clock is offset_verified only when it is known to be the practice's: the practice's zone is the
 * one the clinic writer writes in (the public test database's wall clock, Pacific), and a found row's own offset agrees with
 * that zone at its start. Open Dental formats a time with the offset of the machine doing the formatting, so in general the
 * offset says nothing about the practice; here the test database's server, office and every offset seen are Pacific. Anything
 * else is offset_unverified, and the engine then never calls a call Failed on a time alone.
 */
async function readOnce(reader: Promise<HostedScheduleReader>, ref: string, forSeq: number, now: number, practiceTz: string): Promise<ScheduleReadEvidence> {
  const make = (read: ScheduleRead, history: ScheduleReadEvidence["history"]) =>
    toScheduleEvidence(read, { forSeq, via: "by_id", history, ref, clock: clockFor(read, practiceTz) });
  let r: HostedScheduleReader;
  try {
    r = await reader;
  } catch {
    // No usable keys. Said as a rejected key, never in the error's words.
    return make(couldNot(ref, now, "unauthorized"), { status: "not_read" });
  }
  let read: ScheduleRead;
  try {
    read = await r.readById(ref);
  } catch {
    return make(couldNot(ref, now, "network"), { status: "not_read" });
  }
  let history: ScheduleReadEvidence["history"] = { status: "not_read" };
  if (read.outcome === "absent" && r.readHistory !== undefined) {
    try {
      history = await r.readHistory(ref);
    } catch {
      history = { status: "could_not_read", reason: "network" };
    }
  }
  return make(read, history);
}

/** offset_verified for the writer's own wall-clock zone, and for a found row only when its offset is that zone's offset at its start. */
function clockFor(read: ScheduleRead, practiceTz: string): ScheduleReadEvidence["clock"] {
  if (practiceTz !== OD_WALL_TZ) return "offset_unverified";
  if (read.outcome !== "found") return "offset_verified";
  if (read.startLocal === null || read.startOffsetMinutes === null) return "offset_unverified";
  const abs = Math.abs(read.startOffsetMinutes);
  const text = `${read.startLocal} ${read.startOffsetMinutes < 0 ? "-" : "+"}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
  const od = parseOdTime(text);
  return !isOdTimeError(od) && offsetAgrees(practiceTz, od).agrees ? "offset_verified" : "offset_unverified";
}

function couldNot(ref: string, readAtMs: number, reason: CouldNotReadReason): ScheduleRead {
  return {
    source: "opendental",
    readAtMs,
    outcome: "could_not_read",
    recordId: ref,
    reason,
    error: { code: reason, message: "The practice schedule could not be read.", fix: "Try again in a moment." },
  };
}
