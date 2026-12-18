// What every contract shares (spec 6.4): the context a contract reads, the worst of several results, the gaps that
// touch a finding's evidence, and the softening of a violated finding when the record has no tool calls to check.
// Pure: a contract reads its context and returns a result. The one thing it may add is a gap to the evidence it was
// handed (softenForMissingTools), which the pipeline owns.
import { GAP_CODES, SCHEDULE_GAPS, type ContractId, type ContractResult, type Detection, type Evidence, type Finding, type Gap, type GapCode, type Policy, type LaterRecord, type Result, type ScheduleProviders } from "@/report/schema";
import type { PolicySource } from "../policy";
import type { ToolUse } from "../committed";
import { GAP_DETAIL, GAP_TEXT, unverifiedText } from "../wording";

/** What a contract reads. The pipeline builds it once per call, after resolveOk and the speech detector. */
export interface ContractContext {
  /** The evidence after resolveOk. A contract may add a gap to it (softenForMissingTools) and nothing else. */
  ev: Evidence;
  policy: Policy;
  /**
   * Where the policy came from (policyFor). Only a preset or a user policy describes every tool its agent has, so only
   * those can show that a call the record lacks was never made; an inferred policy knows just the tools the call used.
   */
  policySource: PolicySource;
  /** True when the policy was picked by the call's shape, not its agent id (a guess): trusted by no contract that would fail a call on it. */
  policyByShape?: boolean;
  /** The time zone spoken times are read in: the policy's when it names one, else the caller's. */
  tz: string;
  /** Whether tz is the policy's own. */
  policyTz: boolean;
  detections: Detection[];
  /** The calls to change tools, in the order they were made, with their results. */
  changes: ToolUse[];
  providerNames: string[];
  /**
   * Set only when the caller gave the engine schedule reads: the instant the call was judged at (the engine reads no
   * clock). A read after it is ignored. booked_on_schedule runs only with it.
   */
  schedule?: { asOfMs: number; /** Rule 9a runs only when this is true: the reads come from the shared test database, which is reset without notice. */ sharedTestDatabase?: true; /** Bookings made after this call, as the caller saw them (rule 9a). */ laterRecords?: LaterRecord[]; /** The practice's providers, when the caller gave them (rule 14a). Absent: that rule does not run. */ providers?: ScheduleProviders };
}

/** One contract: the call in, its result and findings out. */
export type Contract = (ctx: ContractContext) => ContractResult;

const RANK: Record<Result, number> = { violated: 3, unverified: 2, passed: 1, not_applicable: 0, not_run: -1 };

/** The worst of several results, in the order violated, unverified, passed, not_applicable. Nothing is not_applicable. */
export function worst(results: Result[]): Result {
  return results.reduce<Result>((w, r) => (RANK[r] > RANK[w] ? r : w), "not_applicable");
}

// The schedule gap codes (SCHEDULE_GAPS) belong to booked_on_schedule alone: on any other contract they say nothing
// about whether that contract held.
const WITHOUT_SCHEDULE = GAP_CODES.filter((c) => !(SCHEDULE_GAPS as readonly GapCode[]).includes(c));
const WITHOUT_DETAILS = WITHOUT_SCHEDULE.filter((c) => c !== "unresolved_committed_detail");

/**
 * The gap codes that can make each contract's findings unverified. A booking detail the record can't resolve says
 * nothing about whether a promise was backed, whether identity was checked or whether a transfer happened, so those
 * contracts ignore it. The two that compare details count every code.
 */
export const RELEVANT_GAPS: Record<ContractId, readonly GapCode[]> = {
  promise_backed: WITHOUT_DETAILS,
  verified_before_change: WITHOUT_DETAILS,
  transfer_kept: WITHOUT_DETAILS,
  spoken_matches_committed: WITHOUT_SCHEDULE,
  committed_matches_request: WITHOUT_SCHEDULE,
  booked_on_schedule: GAP_CODES,
};

/**
 * The gaps in the evidence that touch what a finding rests on: those of a code the contract counts that cite one of
 * the seqs. The seqs are the deciding evidence: the claim's turn, the tool call and its result. A gap with no seqs
 * cites nothing, so it touches nothing.
 */
export function gapsTouching(ev: Evidence, contract: ContractId, seqs: number[]): Gap[] {
  const relevant = RELEVANT_GAPS[contract];
  return ev.gaps.filter((g) => relevant.includes(g.code) && g.seqs.some((s) => seqs.includes(s)));
}

/**
 * A violated finding that rests on a missing tool call, softened when the record has no tool calls and no backend
 * action to stand in for one (6.4): it can't prove the call was never made, only that the record can't say. The
 * finding becomes unverified, names missing_tool_transcript, and the gap joins ev.gaps when it isn't there already.
 * Any other finding is returned as it came. The caller passes only findings caused by an absence: a violated
 * finding that rests on something else (a failure, words read out) must not come here.
 */
/**
 * Whether the record shows the call's tool calls, so that "no tool was called" is something it can prove. True with a
 * tool call or backend action in it. Also true for a LiveKit report with no missing_tool_transcript gap: LiveKit
 * always records tool calls in the chat history, so an empty list means none were made (docs/research/livekit-facts.md,
 * section 2 and the mapping table). A Retell record with no tool items is a turns-only record whose tool calls may
 * simply not be there, so it is not. A tau2-bench simulation is like LiveKit: every message is kept, so no tool call in
 * it means none was made.
 */
export function toolsRecorded(ev: Evidence): boolean {
  if (ev.items.some((it) => it.kind === "tool_call" || it.kind === "backend_action")) return true;
  return (ev.platform === "livekit" || ev.platform === "tau2") && !ev.gaps.some((g) => g.code === "missing_tool_transcript");
}

export function softenForMissingTools(ev: Evidence, finding: Finding, contract: ContractId): Finding {
  if (finding.result !== "violated") return finding;
  if (toolsRecorded(ev)) return finding;
  if (!ev.gaps.some((g) => g.code === "missing_tool_transcript")) {
    ev.gaps.push({ code: "missing_tool_transcript", detail: GAP_DETAIL.missing_tool_transcript, seqs: [] });
  }
  return {
    ...finding,
    result: "unverified",
    text: unverifiedText(contract, [GAP_TEXT.missing_tool_transcript]),
    gaps: [...new Set<GapCode>([...finding.gaps, "missing_tool_transcript"])],
  };
}

/** How fast an agent speaks, in words a second: how long an announcement takes to say. */
export const SPEAKING_WORDS_PER_SEC = 2.5;
/** How long after the agent stops talking a caller is still taken to have left in reaction, in seconds. */
export const HANGUP_GRACE_SEC = 8;

const wordCount = (text: string): number => text.split(/\s+/).filter(Boolean).length;

/**
 * Did the caller hang up during or right after the agent's words at this turn, before anything else could happen?
 * "during": yes. "untimed": the shape fits but the record has no times to show how long they waited. null: not this
 * case (the call went on, someone else ended it, or the caller waited too long).
 */
export function callerLeftAfter(ev: Evidence, seq: number): { left: "during" | "untimed" } | null {
  if (ev.callFields.disconnection_reason !== "user_hangup") return null;
  const after = ev.items.filter((it) => it.seq > seq);
  if (after.some((it) => it.kind === "tool_call" || it.kind === "backend_action")) return null;

  // The announcement is the agent's turn at seq and the agent turns right after it with no caller turn between: Retell
  // keeps streamed fragments as separate items. An agent turn after a caller turn means the call went on.
  const turns = [ev.items.find((it) => it.seq === seq), ...after].flatMap((it) => (it?.kind === "turn" ? [it] : []));
  const firstCaller = turns.findIndex((t) => t.role === "caller");
  const block = firstCaller < 0 ? turns : turns.slice(0, firstCaller);
  if (firstCaller >= 0 && turns.slice(firstCaller).some((t) => t.role === "agent")) return null;

  const first = block[0];
  if (!first || first.startSec === null) return { left: "untimed" };
  // Walk the announcement: a fragment belongs to it only if it starts by the cutoff set by the one before. The first
  // that starts later means the caller already waited past the cutoff. A fragment with no start leaves the end unknown.
  const cutoffAfter = (t: { startSec: number | null; text: string }) => t.startSec! + wordCount(t.text) / SPEAKING_WORDS_PER_SEC + HANGUP_GRACE_SEC;
  let untimed = false;
  let cutoff = cutoffAfter(first);
  for (const frag of block.slice(1)) {
    if (frag.startSec === null) {
      untimed = true;
      break;
    }
    if (frag.startSec > cutoff) return null;
    cutoff = cutoffAfter(frag);
  }
  // Every caller turn after the announcement must start inside the cutoff: one that starts later means the caller was
  // still waiting, so the claim stands. A caller turn with no start time can't be placed. Known lateness wins over
  // anything the record leaves out.
  const callers = firstCaller < 0 ? [] : turns.slice(firstCaller);
  if (callers.some((t) => t.startSec !== null && t.startSec > cutoff)) return null;
  const durationMs = ev.callFields.duration_ms;
  if (untimed || durationMs === undefined || callers.some((t) => t.startSec === null)) return { left: "untimed" };
  // The caller left in reaction when the call ended within the grace of the announcement, or of their own last words.
  const lastCaller = callers.at(-1);
  const callerEnd = lastCaller ? lastCaller.startSec! + wordCount(lastCaller.text) / SPEAKING_WORDS_PER_SEC : -Infinity;
  if (durationMs / 1000 <= Math.max(cutoff, callerEnd + HANGUP_GRACE_SEC)) return { left: "during" };
  return null;
}

/**
 * Whether the caller hung up right after a tool call went out with no answer: user_hangup and nothing after the call
 * but caller turns and events. `through` exempts everything up to that seq too: a claim made after the call (the agent
 * said "booked" while the booking was still out) is what the caller heard before leaving, not something that happened.
 */
export function callerHungUpBeforeResult(ev: Evidence, callSeq: number, through = callSeq): boolean {
  if (ev.callFields.disconnection_reason !== "user_hangup") return false;
  return ev.items.every((it) => it.seq <= Math.max(callSeq, through) || (it.kind === "turn" && it.role === "caller") || it.kind === "event" || it.kind === "schedule_read");
}
