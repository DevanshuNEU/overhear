// Where a call made on the public demo stands, and what the engine made of it. Hosted only, in memory only: the call
// itself is never written to disk or the database (the webhook only logs the event type and call id), and a restart forgets every
// call. The demo clinic's tool calls are logged separately and deleted after a day (src/demo/ensure.ts). Retell
// itself records calls on the demo account; Overhear keeps a call's outcome in memory for an hour (READY_TTL_MS) and shows it only to
// the browser whose signed cookie names it.
//
// One ask is one get-call request on the server's own Retell key, and never more than one per call every 2 seconds: the last
// answer is kept for that long, and asks that arrive together share one request. A call whose agent is not the demo agent is
// answered as not found, so this route cannot be used to read any other call on the account. Once a call has ended and Retell
// has its transcript, the engine's outcome is kept (50 calls, an hour) for the call list's row and the report page.
//
// On the Open Dental backend, a call whose policy carries a schedule is also read against the practice schedule once its bookings
// have settled (src/demo-call/schedule.ts). Those reads are rows in schedule_reads, so they survive a restart. While one is still
// to come the answer is ready with scheduleReads (the seconds until each is due) and is asked again on the next poll.
//
// The wait follows the local test call (src/pull/test-call.ts): processing until the transcript is there, an empty transcript
// is read as it is after EMPTY_TRANSCRIPT_GRACE_MS, and a call that never fills in times out RESULT_TIMEOUT_MS after it ended.
import { resolveOdKeys } from "@/clinic/od-keys";
import { fromRetell } from "@/engine/adapters/retell";
import { analyzeRetellCall } from "@/engine/analyze";
import { policyFor } from "@/engine/policy";
import type { EngineOptions, Outcome } from "@/engine/types";
import { clinicBackendSettings, env } from "@/lib/env";
import { createOpenDentalReader } from "@/schedule/opendental/client";
import { bookingSummary } from "./booking";
import { hostedSchedule, type HostedSchedule, type HostedScheduleReader, type PendingRead } from "./schedule";
import { rowFor, type PullRow } from "@/pull/pull";
import { EMPTY_TRANSCRIPT_GRACE_MS, RESULT_TIMEOUT_MS } from "@/pull/test-call";
import { getCall, RETELL_ID, toMeta } from "@/pull/retell-source";
import { CallReportSchema, type CallReport } from "@/report/schema";
import type { DemoCallErrorCode } from "./words";

/** How long an ended call with turns but no tool calls yet waits for Retell to add them, before it is read as it is. */
export const TOOL_TRANSCRIPT_GRACE_MS = 45 * 1000;
/** The least time between two Retell requests for one call. */
export const MIN_ASK_MS = 2000;
/** How many outcomes are kept, and for how long. */
export const MAX_READY = 50;
export const READY_TTL_MS = 60 * 60 * 1000;
/** How long a call may wait on the practice schedule before its page shows the verdict it has. The same five minutes the card on the sample list waits. */
export const SCHEDULE_WAIT_MAX_MS = 5 * 60 * 1000;
/** How many calls' last answers and end times are remembered, so a stream of ids cannot grow the maps. */
const MAX_TRACKED = 200;

export type DemoResult =
  | { status: "processing" }
  | { status: "did_not_connect" }
  | { status: "timeout" }
  // scheduleReads is there only while a read of the practice schedule is still to come: the seconds until each is due.
  // booking is the booking the call made in words, sent with scheduleReads so the card can say what it is waiting to confirm.
  | { status: "ready"; row: PullRow; scheduleReads?: PendingRead[]; booking?: string };
export type DemoAnswer = { ok: true; result: DemoResult } | { ok: false; code: DemoCallErrorCode };

// pending: schedule reads still to come. While there are any, the answer is not final and is made again on the next poll.
type Ready = { row: PullRow; report: CallReport | null; at: number; pending: PendingRead[]; booking?: string; waitingSince: number };
type Last = { at: number; answer: DemoAnswer };
type State = { ready: Map<string, Ready>; last: Map<string, Last>; endedAt: Map<string, number>; inflight: Map<string, Promise<DemoAnswer>> };

const g = globalThis as typeof globalThis & { __overhearDemoCalls?: State };
const state = (): State => (g.__overhearDemoCalls ??= { ready: new Map(), last: new Map(), endedAt: new Map(), inflight: new Map() });

/** Forgets every call. For tests. */
export function resetDemoCalls(): void {
  g.__overhearDemoCalls = undefined;
}

/** How many calls' last answers are held. For tests. */
export function lastAnswerCount(): number {
  return state().last.size;
}

/** Drops the last answers (a list row can hold a verdict, a headline and a lead) once they are as old as an outcome may be. */
function dropOldAnswers(now: number): void {
  const s = state();
  for (const [id, hit] of s.last) if (now - hit.at > READY_TTL_MS) s.last.delete(id);
}

export type Deps = {
  now?: () => number;
  getCall?: (key: string, id: string) => Promise<unknown>;
  /** The clinic backend; default from CLINIC_BACKEND. Only "opendental" reads the practice schedule. */
  backend?: "local" | "opendental";
  /** The database holding schedule_reads; default the app's own. */
  db?: unknown;
  /** The schedule reader; default Open Dental's, with the stored keys. */
  scheduleReader?: () => Promise<HostedScheduleReader>;
  /** Where the practice's providers come from; default the demo clinic's own table (see HostedScheduleOptions). */
  providerSource?: "demo_clinic" | "reader";
};

/** Where Retell may put a call's transcript, in the engine adapter's reading order (src/engine/adapters/retell.ts). */
const TRANSCRIPT_SOURCES = ["transcript_with_tool_calls", "scrubbed_transcript_with_tool_calls", "transcript_object"] as const;

const isRec =(v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const fail = (code: DemoCallErrorCode): DemoAnswer => ({ ok: false, code });

function trim<V>(map: Map<string, V>, max: number): void {
  for (const id of [...map.keys()].slice(0, Math.max(0, map.size - max))) map.delete(id);
}

function liveReady(id: string, now: number): Ready | undefined {
  const s = state();
  const hit = s.ready.get(id);
  if (hit && now - hit.at > READY_TTL_MS) {
    s.ready.delete(id);
    return undefined;
  }
  return hit;
}

/** A call still waiting on a schedule read, as of `now`: the seconds until the soonest read is due, and the booking in words. Undefined when none is waiting or the call is not kept. */
export function demoCallWaiting(callId: string, now: number = Date.now()): { dueInSec: number; booking?: string } | undefined {
  const hit = liveReady(callId, now);
  if (!hit || hit.pending.length === 0 || now - hit.waitingSince > SCHEDULE_WAIT_MAX_MS) return undefined;
  const dueInSec = Math.max(0, Math.ceil(Math.min(...hit.pending.map((p) => p.dueInSec)) - (now - hit.at) / 1000));
  return { dueInSec, ...(hit.booking ? { booking: hit.booking } : {}) };
}

/** The report of a call this server checked, while it is kept. */
export function cachedDemoReport(callId: string, now: number = Date.now()): CallReport | undefined {
  return liveReady(callId, now)?.report ?? undefined;
}

/** True when the engine's outcome, as JSON, holds the key: the call's own words never should. */
const holdsKey = (value: unknown, key: string): boolean => JSON.stringify(value).includes(key);

function analyze(raw: unknown, agentId: string, schedule?: EngineOptions["schedule"]): Outcome {
  try {
    // UTC, as on the sample list: the demo agent's own policy names the zone for spoken times.
    return analyzeRetellCall(raw, { tz: "UTC", demoAgentId: agentId, ...(schedule ? { schedule } : {}) });
  } catch {
    return { kind: "error", callId: null, message: "Could not check this call." };
  }
}

const NO_SCHEDULE: HostedSchedule = { pending: [] };

/**
 * The practice schedule's part of a call that has ended: the stored reads (taking any that are due) and what is still
 * waiting. Only on the Open Dental backend, and only when the call's own policy carries a schedule; anything else, and any
 * failure, is none, so the call is checked as it always was. Never throws.
 */
async function scheduleFor(raw: unknown, agentId: string, deps: Deps, now: number): Promise<HostedSchedule> {
  try {
    if ((deps.backend ?? clinicBackendSettings().backend) !== "opendental") return NO_SCHEDULE;
    const adapted = fromRetell(raw);
    if (adapted.kind !== "evidence") return NO_SCHEDULE;
    const { policy } = policyFor(adapted.evidence, { agentId: adapted.agentId, demoAgentId: agentId });
    if (policy.schedule === undefined) return NO_SCHEDULE;
    const db = deps.db ?? (await import("@/db/client")).db;
    // The default gate: reads are spaced, since the test database is shared.
    const reader = deps.scheduleReader ?? (async () => createOpenDentalReader({ keys: await resolveOdKeys() }));
    return await hostedSchedule({ db, evidence: adapted.evidence, policy, now, reader, ...(deps.providerSource ? { providerSource: deps.providerSource } : {}) });
  } catch {
    return NO_SCHEDULE;
  }
}

/**
 * Where a demo call stands. Only for an id that passed the cookie check. Never throws: every way it can stop is a code.
 * `processing` while the call has not ended or Retell has no transcript yet; `ready` with the list row once it has.
 */
export function demoCallResult(callId: string, deps: Deps = {}): Promise<DemoAnswer> {
  if (!RETELL_ID.test(callId)) return Promise.resolve(fail("not_found"));
  const s = state();
  const now = (deps.now ?? Date.now)();
  dropOldAnswers(now);
  const ready = liveReady(callId, now);
  // A call still waiting on a schedule read is asked again, so its countdown and its report move on.
  if (ready && ready.pending.length === 0) return Promise.resolve({ ok: true, result: { status: "ready", row: ready.row } });
  const last = s.last.get(callId);
  if (last && now - last.at < MIN_ASK_MS) return Promise.resolve(last.answer);
  const running = s.inflight.get(callId);
  if (running) return running;
  const run = ask(callId, deps, now).then((answer) => {
    s.last.set(callId, { at: (deps.now ?? Date.now)(), answer });
    trim(s.last, MAX_TRACKED);
    return answer;
  });
  const done = run.finally(() => {
    if (s.inflight.get(callId) === done) s.inflight.delete(callId);
  });
  s.inflight.set(callId, done);
  return done;
}

async function ask(callId: string, deps: Deps, now: number): Promise<DemoAnswer> {
  const s = state();
  try {
    const agentId = env.RETELL_AGENT_ID;
    const key = env.RETELL_API_KEY;
    if (!agentId) return fail("not_configured");
    let raw: unknown;
    try {
      raw = await (deps.getCall ?? getCall)(key, callId);
    } catch (err) {
      // A call Retell does not have is not found; any other trouble is said in our words, never Retell's.
      const status = isRec(err) && typeof err.status === "number" ? err.status : undefined;
      return fail(status === 404 ? "not_found" : "unavailable");
    }
    if (!isRec(raw) || raw.call_id !== callId) return fail("unreadable");
    // Only the demo agent's calls: the server key can read every call on the account, so this is the line that keeps them private.
    if (raw.agent_id !== agentId) return fail("not_found");

    const status = raw.call_status;
    // Retell can end a call the visitor really talked on with status "error" (a failure mid-call). That call has turns and is
    // checked like any other; only an error with no conversation at all means it never connected.
    const talked = TRANSCRIPT_SOURCES.some((k) => Array.isArray(raw[k]) && (raw[k] as unknown[]).length > 0);
    if (status === "not_connected" || (status === "error" && !talked)) return { ok: true, result: { status: "did_not_connect" } };
    if (status !== "ended" && status !== "error") return { ok: true, result: { status: "processing" } };

    const endedAt = s.endedAt.get(callId) ?? now;
    s.endedAt.set(callId, endedAt);
    trim(s.endedAt, MAX_TRACKED);
    // The same sources, in the same order, as the engine's Retell adapter: the first one with turns is what it reads.
    // Retell fills transcript_object first and the transcripts with tool calls a few seconds later (seen on a real demo
    // call, 2026-11-22). Reading the turns alone would check the call without its tool calls and keep that for an hour,
    // so a turns-only record waits TOOL_TRANSCRIPT_GRACE_MS for them; after that it is read as it is (an account that
    // never keeps tool calls).
    const sources = TRANSCRIPT_SOURCES.map((key) => raw[key]);
    const has = (t: unknown) => Array.isArray(t) && t.length > 0;
    const withTools = has(raw.transcript_with_tool_calls) || has(raw.scrubbed_transcript_with_tool_calls);
    const turnsOnly = !withTools && has(raw.transcript_object);
    const waited = now - endedAt;
    if (withTools || (turnsOnly && waited >= TOOL_TRANSCRIPT_GRACE_MS) || (!turnsOnly && sources.some(Array.isArray) && waited >= EMPTY_TRANSCRIPT_GRACE_MS)) {
      const meta = toMeta(raw);
      if (meta === null) return fail("unreadable");
      // The reads are made (or loaded) from the call's own end time, never from when this server first saw it, so a restart changes nothing.
      const hosted = await scheduleFor(raw, agentId, deps, now);
      let outcome = analyze(raw, agentId, hosted.schedule);
      if (holdsKey(outcome, key)) outcome = { kind: "error", callId, message: "Could not check this call." };
      let report: CallReport | null = null;
      if (outcome.kind === "report") {
        const parsed = CallReportSchema.safeParse(outcome.report);
        if (parsed.success) report = parsed.data;
        else outcome = { kind: "error", callId, message: "Could not check this call." };
      }
      const row = rowFor(meta, report ? { kind: "report", report } : outcome);
      const waiting = hosted.pending.length > 0;
      const booking = waiting ? bookingSummary(report) : undefined;
      // When the wait began: the first answer that had a read to come. Kept across asks, so the report page can give up at the same five minutes the card does.
      const earlier = s.ready.get(callId);
      const waitingSince = earlier && earlier.pending.length > 0 ? earlier.waitingSince : now;
      s.ready.set(callId, { row, report, at: now, pending: hosted.pending, waitingSince, ...(booking ? { booking } : {}) });
      trim(s.ready, MAX_READY);
      return { ok: true, result: { status: "ready", row, ...(waiting ? { scheduleReads: hosted.pending, ...(booking ? { booking } : {}) } : {}) } };
    }
    if (now - endedAt >= RESULT_TIMEOUT_MS) return { ok: true, result: { status: "timeout" } };
    return { ok: true, result: { status: "processing" } };
  } catch {
    return fail("failed");
  }
}
