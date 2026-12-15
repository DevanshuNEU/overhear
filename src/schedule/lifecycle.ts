// The two-read lifecycle of one booked appointment. PURE: a file and an event in, a file and the next due read out.
// No clock, no network, no disk. The caller (run-due.ts) reads the schedule and hands the read back as an event.
//
//   awaiting_settle --found, active-------------------------> on_schedule
//   awaiting_settle --found, not holding a slot-------------> changed_after_call
//   awaiting_settle --absent, history has a removal---------> ghost (during the call) or changed_after_call (after)
//   awaiting_settle --absent, history has other events------> changed_after_call
//   awaiting_settle --absent, history has 0 events----------> pending (first sample)
//   awaiting_settle/pending --a read could not be made------> read_failed (backoff 1, 5, 15, 15 ... minutes)
//   pending --absent, 0 events, 30 s or more after sample 1-> ghost
//   pending --absent, 0 events, under 30 s after sample 1---> pending (sample not counted)
//   pending --found, active---------------------------------> on_schedule
//   read_failed --a read succeeds---------------------------> the state it resumes, then as above
//   on_schedule --morning read: found, active---------------> on_schedule (a moved start is recorded)
//   on_schedule --morning read: found, not holding a slot---> changed_after_call
//   on_schedule --morning read: absent----------------------> gone_after_call
//   ghost/gone_after_call --recheck or morning: found, active-> closed_fixed
//   ghost/gone_after_call --recheck: anything else----------> unchanged
//
// A second read never turns an on_schedule into a verdict change except gone_after_call (a list alert, not a Failed)
// or changed_after_call when the row no longer holds a slot. A read that could not be made is never absent.
import { wallToInstants } from "@/engine/schedule-time";
import { wallClock } from "@/engine/spoken";
import { CheckFileSchema, type CheckFile, type CheckState, type Due, type ReadEvidence, type ReadKind } from "./check-file";

const MIN = 60_000;
/** After a failed read: wait 1 minute, then 5, then 15, and keep 15. */
export const BACKOFF_MS = [1 * MIN, 5 * MIN, 15 * MIN] as const;
/** After this many failed reads in a row a check stops retrying and stays "read_failed": could not check, never Failed. */
export const MAX_RETRY_ATTEMPTS = 8;
/** Two settled absent reads this far apart (or more) make a ghost. */
export const GHOST_GAP_MS = 30_000;
/** A ghost or gone booking is looked at again this often, for a day. */
export const RECHECK_EVERY_MS = 60 * MIN;
export const RECHECK_WINDOW_MS = 24 * 60 * MIN;
/** A ghost or gone booking whose recheck failed waits at least this long before the morning read is tried again. */
const MORNING_RETRY_MS = 15 * MIN;
/** At most this many reads are kept. Past it the oldest read that could not be made goes first, then the oldest. */
export const MAX_READS = 200;

export type Event = { type: "read"; evidence: ReadEvidence } | { type: "tick" };

export type NewCheck = {
  callId: string;
  forSeq: number;
  ref: string;
  practiceTz: string;
  callEndMs: number;
  settleMs: number;
  visitDate: string | null;
  nowMs: number;
};

/** A new check, waiting for the call to settle. Throws when the fields do not make a valid file. */
export function newCheck(input: NewCheck): CheckFile {
  const file: CheckFile = {
    version: 1,
    callId: input.callId,
    forSeq: input.forSeq,
    ref: input.ref,
    practiceTz: input.practiceTz,
    callEndMs: input.callEndMs,
    settleMs: input.settleMs,
    visitDate: input.visitDate,
    createdAtMs: input.nowMs,
    state: "awaiting_settle",
    reads: [],
    lastReadAtMs: null,
    absentSamples: [],
    morningAtMs: null,
    recheckUntilMs: null,
    retry: null,
    failures: 0,
    startLocal: null,
    moves: [],
    history: [{ atMs: input.nowMs, from: null, to: "awaiting_settle", why: "created" }],
  };
  return CheckFileSchema.parse(file);
}

/** The practice-local day, "yyyy-MM-dd", of an instant. Null when the instant or the zone is unusable. */
export function visitDateOf(startMs: number | null, practiceTz: string): string | null {
  if (startMs === null || !Number.isFinite(startMs)) return null;
  const w = wallClock(startMs, practiceTz);
  if (!w) return null;
  const p = (n: number, w2 = 2) => String(n).padStart(w2, "0");
  return `${p(w.y, 4)}-${p(w.m)}-${p(w.d)}`;
}

/** 06:00 practice time on `date`, or null when the date or zone is unusable. */
export function morningInstant(date: string, practiceTz: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return null;
  const at = wallToInstants(practiceTz, { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]), h: 6, mi: 0, s: 0 });
  return at[0] ?? null;
}

/** The morning read's time, or null when the visit date is unknown or 06:00 is already past. */
function planMorning(file: CheckFile, nowMs: number): number | null {
  if (file.visitDate === null) return null;
  const at = morningInstant(file.visitDate, file.practiceTz);
  return at !== null && at > nowMs ? at : null;
}

const settledAt = (file: CheckFile) => file.callEndMs + file.settleMs;
const isBroken = (s: CheckState) => s === "ghost" || s === "gone_after_call";

/** The next read this check needs, or null when it needs none. Pure: the same file always gives the same answer. */
export function dueOf(file: CheckFile): Due | null {
  if (file.state === "closed_fixed") return null;
  if (file.retry !== null) return { atMs: file.retry.nextAtMs, kind: file.retry.kind };
  switch (file.state) {
    case "awaiting_settle":
      return { atMs: settledAt(file), kind: "first" };
    case "pending": {
      const last = file.absentSamples[file.absentSamples.length - 1];
      return { atMs: (last ?? settledAt(file)) + GHOST_GAP_MS, kind: "confirm" };
    }
    case "on_schedule":
    case "changed_after_call":
      return file.morningAtMs === null ? null : { atMs: file.morningAtMs, kind: "morning" };
    case "ghost":
    case "gone_after_call": {
      const base = file.lastReadAtMs ?? file.createdAtMs;
      const recheck = file.recheckUntilMs !== null && base + RECHECK_EVERY_MS <= file.recheckUntilMs ? { atMs: base + RECHECK_EVERY_MS, kind: "recheck" as const } : null;
      const morning = file.morningAtMs === null ? null : { atMs: Math.max(file.morningAtMs, base + MORNING_RETRY_MS), kind: "morning" as const };
      if (recheck && morning) return recheck.atMs <= morning.atMs ? recheck : morning;
      return recheck ?? morning;
    }
    case "read_failed":
      return null;
  }
}

function addRead(reads: ReadEvidence[], r: ReadEvidence): ReadEvidence[] {
  const out = [...reads, r];
  while (out.length > MAX_READS) {
    const i = out.findIndex((x) => x.outcome === "could_not_read");
    out.splice(i === -1 ? 0 : i, 1);
  }
  return out;
}

function moveTo(file: CheckFile, to: CheckState, why: string, nowMs: number): CheckFile {
  if (file.state === to) return file;
  return { ...file, state: to, history: [...file.history, { atMs: nowMs, from: file.state, to, why }] };
}

/**
 * A check that is still waiting for its first answer (or the second sample of an absence) and holds absent samples read under other
 * Open Dental keys than `keysStamp`: the same check with those samples cleared and sent back to awaiting_settle, so the next read
 * is a first read of the new pair's database. Null when nothing needs to change: a check that has no samples, was read under this
 * pair (an old file with no stamp counts as an unknown pair), or is settled. A settled check is never touched.
 */
export function resetForNewKeys(file: CheckFile, keysStamp: string | null, nowMs: number): CheckFile | null {
  if (file.absentSamples.length === 0 || (file.absentKeys ?? null) === keysStamp) return null;
  const waiting = (s: CheckState) => s === "awaiting_settle" || s === "pending";
  if (!waiting(file.retry !== null ? file.retry.resume : file.state)) return null;
  const f: CheckFile = { ...file, absentSamples: [] };
  if (keysStamp === null) delete f.absentKeys;
  else f.absentKeys = keysStamp;
  if (f.retry !== null) return { ...f, retry: { ...f.retry, resume: "awaiting_settle", kind: f.retry.kind === "confirm" ? "first" : f.retry.kind } };
  return moveTo(f, "awaiting_settle", "keys_changed", nowMs);
}

/** True once the practice-local day is past the day of the visit. False when the visit day is unknown. */
function visitDayOver(file: CheckFile, nowMs: number): boolean {
  const today = visitDateOf(nowMs, file.practiceTz);
  return file.visitDate !== null && today !== null && today > file.visitDate;
}

/**
 * A check that is waiting to retry a failed read, after its visit day ended: the same check with no retry, left in
 * "read_failed" (could not check, never Failed). Null when it is not that case. Run before a read is dispatched.
 */
export function expireRetry(file: CheckFile, nowMs: number): CheckFile | null {
  if (file.retry === null || !visitDayOver(file, nowMs)) return null;
  return moveTo({ ...file, retry: null }, "read_failed", "visit_day_over", nowMs);
}

type Verdict = { to: CheckState; why: string; sample?: boolean };

/** What one read says about a booking that has not had its first answer yet (awaiting_settle or pending). */
function judgeFirst(file: CheckFile, ev: ReadEvidence): Verdict | "failed" {
  if (ev.outcome === "could_not_read") return "failed";
  if (ev.outcome === "found") {
    return ev.row?.active === true ? { to: "on_schedule", why: "found_active" } : { to: "changed_after_call", why: "found_not_holding_a_slot" };
  }
  // absent. Before the settle time it proves nothing: wait.
  if (ev.readAtMs < settledAt(file)) return { to: "awaiting_settle", why: "absent_before_settle" };
  const h = ev.history;
  if (h.status !== "read") return "failed";
  if (h.deletedAtMs !== null) {
    return h.deletedAtMs <= file.callEndMs ? { to: "ghost", why: "removed_during_call" } : { to: "changed_after_call", why: "removed_after_call" };
  }
  if (h.events > 0) return { to: "changed_after_call", why: "absent_with_history" };
  return { to: "pending", why: "absent_no_history", sample: true };
}

/** What a later read says about a booking whose first answer is in. */
function judgeLater(state: CheckState, ev: ReadEvidence): Verdict | "failed" {
  if (ev.outcome === "could_not_read") return "failed";
  const active = ev.outcome === "found" && ev.row?.active === true;
  if (isBroken(state)) return active ? { to: "closed_fixed", why: "found_active_again" } : { to: state, why: "still_not_there" };
  if (state === "on_schedule") {
    if (active) return { to: "on_schedule", why: "morning_found_active" };
    if (ev.outcome === "found") return { to: "changed_after_call", why: "morning_not_holding_a_slot" };
    return { to: "gone_after_call", why: "morning_absent" };
  }
  return { to: state, why: "morning_no_change" };
}

/**
 * Applies one event. A tick only recomputes what is due. A read is recorded and then judged against the read that was
 * due. A read that arrives when nothing is due is recorded and changes no state.
 */
export function next(file: CheckFile, event: Event, nowMs: number): { file: CheckFile; due: Due | null } {
  if (event.type === "tick") return { file, due: dueOf(file) };
  const ev = event.evidence;
  const slot: ReadKind | null = dueOf(file)?.kind ?? null;
  let f: CheckFile = { ...file, reads: addRead(file.reads, ev), lastReadAtMs: ev.readAtMs };
  if (slot === null) return { file: f, due: dueOf(f) };

  const from: CheckState = file.retry !== null ? file.retry.resume : file.state;
  const first = from === "awaiting_settle" || from === "pending";
  if (ev.outcome === "found" && ev.row?.startLocal != null) {
    const seen = ev.row.startLocal;
    if (f.startLocal === null) f = { ...f, startLocal: seen };
    else if (f.startLocal !== seen) f = { ...f, moves: [...f.moves, { atMs: ev.readAtMs, from: f.startLocal, to: seen }].slice(-50), startLocal: seen };
  }

  const v = first ? judgeFirst(f, ev) : judgeLater(from, ev);

  if (v === "failed") {
    const attempts = (file.retry?.attempts ?? 0) + 1;
    const wait = BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)];
    f = { ...f, failures: f.failures + 1 };
    // A ghost stays a ghost while a recheck fails: it is still on the list, and the next recheck comes on its own clock.
    if (isBroken(from)) return { file: { ...f, retry: null }, due: dueOf({ ...f, retry: null }) };
    // Give up for good after too many failures in a row, or once the visit day is over: nothing more to learn by asking.
    const over = attempts >= MAX_RETRY_ATTEMPTS || visitDayOver(file, nowMs);
    f = { ...f, retry: over ? null : { attempts, nextAtMs: nowMs + wait, kind: slot, resume: from } };
    f = moveTo(f, "read_failed", `read_failed_${ev.outcome === "could_not_read" ? ev.reason : "history"}`.slice(0, 80), nowMs);
    return { file: f, due: dueOf(f) };
  }

  f = { ...f, retry: null };
  // The read worked: leave read_failed for the state it was in, then judge as for any read.
  if (f.state === "read_failed") f = { ...f, state: from, history: [...f.history, { atMs: nowMs, from: "read_failed", to: from, why: "read_recovered" }] };
  if (slot === "morning") f = { ...f, morningAtMs: null };
  if (v.sample) {
    const samples = [...f.absentSamples.filter((t) => t !== ev.readAtMs), ev.readAtMs].sort((a, b) => a - b);
    const span = samples[samples.length - 1] - samples[0];
    f = { ...f, absentSamples: samples.slice(-10) };
    if (span >= GHOST_GAP_MS) f = moveTo(f, "ghost", "absent_twice_no_history", nowMs);
    else f = moveTo(f, "pending", v.why, nowMs);
  } else {
    if (v.to !== "pending") f = { ...f, absentSamples: [] };
    f = moveTo(f, v.to, v.why, nowMs);
  }

  // First answer is in: plan the second read, and the rechecks for a booking that is not there.
  if (first && f.state !== "pending" && f.state !== "awaiting_settle") f = { ...f, morningAtMs: planMorning(f, nowMs) };
  if (isBroken(f.state) && f.recheckUntilMs === null) f = { ...f, recheckUntilMs: nowMs + RECHECK_WINDOW_MS };
  return { file: f, due: dueOf(f) };
}
