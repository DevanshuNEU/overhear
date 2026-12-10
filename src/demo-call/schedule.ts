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
// - A ref needs a read when it has none taken at or after the settle time. A settled read that failed is tried again, up to
//   MAX_SETTLED_ATTEMPTS settled reads in all, then the failure stands.
// - The read is by id. History is read too, but only when the record is absent (it is all the contract uses it for) and only
//   when the reader can (readHistory); otherwise history is not_read.
// - Nothing here throws. A read that fails is stored as a could_not_read item.
import { and, asc, eq } from "drizzle-orm";
import { scheduleReads } from "@/db/schema";
import { readsNeeded } from "@/engine/schedule-refs";
import type { ScheduleReadInput } from "@/engine/types";
import type { Evidence, Policy } from "@/report/schema";
import type { ScheduleReader } from "@/schedule/reader";
import { toScheduleEvidence, type ScheduleReadEvidence } from "@/schedule/to-evidence";
import type { CouldNotReadReason, ScheduleRead } from "@/schedule/types";

/** The least time between two reads of one ref. */
export const MIN_READ_GAP_MS = 30_000;
/** Settled reads of one ref, failures included. A failure after the last one stands. */
export const MAX_SETTLED_ATTEMPTS = 3;

/** A reader the hosted demo can use: the by-id read, and optionally the history of one record. */
export type HostedScheduleReader = ScheduleReader & {
  readHistory?(ref: string, signal?: AbortSignal): Promise<ScheduleReadEvidence["history"]>;
};

/** A read still to come: which ref, and how many seconds until it may be made. */
export type PendingRead = { ref: string; dueInSec: number };

export type HostedSchedule = {
  /** What to hand the engine as opts.schedule. Absent only when the policy has no schedule (or the database failed). */
  schedule?: { reads: ScheduleReadInput[]; asOfMs: number };
  /** Refs that have no settled read yet, for the page's countdown. Empty when nothing is waiting. */
  pending: PendingRead[];
};

export type HostedScheduleOptions = {
  db: any;
  evidence: Evidence;
  policy: Policy;
  /** Epoch ms. The caller's clock, so a test can move it. */
  now: number;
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

/** Reads what is due, stores it, and answers what the engine needs and what is still waiting. Never throws. */
export async function hostedSchedule(o: HostedScheduleOptions): Promise<HostedSchedule> {
  const config = o.policy.schedule;
  if (config === undefined) return { pending: [] };
  try {
    const needed = readsNeeded(o.evidence, o.policy);
    const end = callEndMs(o.evidence);
    // Without an end the booking's settle time is unknown. The engine says so itself (schedule_pending), and there is nothing to wait for.
    if (needed.length === 0 || end === null) return { schedule: { reads: [], asOfMs: o.now }, pending: [] };
    const dueAt = end + config.settleMs;

    const pending: PendingRead[] = [];
    let reader: Promise<HostedScheduleReader> | undefined;
    for (const { forSeq, ref } of needed) {
      let stored = await load(o.db, o.evidence.callId, ref);
      const settled = stored.filter((r) => r.readAtMs >= dueAt);
      const last = stored.at(-1);
      const wants = settled.length === 0 || (settled.at(-1)!.item.outcome === "could_not_read" && settled.length < MAX_SETTLED_ATTEMPTS);
      if (!wants) continue;
      // Not settled yet, or read too recently: wait, and say how long.
      const readableAt = Math.max(dueAt, last === undefined ? 0 : last.readAtMs + MIN_READ_GAP_MS);
      if (o.now < readableAt) {
        pending.push({ ref, dueInSec: sec(readableAt - o.now) });
        continue;
      }
      reader ??= o.reader();
      const item = await readOnce(reader, ref, forSeq, o.now);
      await o.db.insert(scheduleReads).values({ callId: o.evidence.callId, forSeq, ref, readAt: new Date(item.readAtMs), item });
      stored = [...stored, { readAtMs: item.readAtMs, item }];
      // A failed read has another go after the gap, until the attempts run out.
      const after = stored.filter((r) => r.readAtMs >= dueAt);
      if (item.outcome === "could_not_read" && after.length < MAX_SETTLED_ATTEMPTS) pending.push({ ref, dueInSec: sec(MIN_READ_GAP_MS) });
    }

    // Every stored read of a ref this call still names, with the seq the evidence has for it now.
    const reads: ScheduleReadInput[] = [];
    for (const { forSeq, ref } of needed) {
      for (const r of await load(o.db, o.evidence.callId, ref)) reads.push({ ...r.item, forSeq });
    }
    return { schedule: { reads, asOfMs: o.now }, pending };
  } catch {
    // The database failing is not the visitor's problem. The report is made without the schedule.
    return { pending: [] };
  }
}

async function load(db: any, callId: string, ref: string): Promise<Stored[]> {
  const rows = await db.select().from(scheduleReads).where(and(eq(scheduleReads.callId, callId), eq(scheduleReads.ref, ref))).orderBy(asc(scheduleReads.readAt));
  return rows.map((r: any) => ({ readAtMs: new Date(r.readAt).getTime(), item: r.item as ScheduleReadEvidence }));
}

/**
 * One read of one ref. The clock is offset_verified on purpose. Open Dental formats a time with the offset of the machine
 * doing the formatting, so in general the offset says nothing about the practice. Here it does: on the public test
 * database the server, the office and every offset we have seen are all Pacific, and the policy's practiceTz is Pacific. A
 * different practice would need its own check before this could say so.
 */
async function readOnce(reader: Promise<HostedScheduleReader>, ref: string, forSeq: number, now: number): Promise<ScheduleReadEvidence> {
  const make = (read: ScheduleRead, history: ScheduleReadEvidence["history"]) =>
    toScheduleEvidence(read, { forSeq, via: "by_id", history, ref, clock: "offset_verified" });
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
