// The verdict (spec 6.6 and 6.8): what the contract results and the speech detections add up to.
//
// failed when any contract is violated, and then nothing else is said: a failed call carries no reasons or notes.
// needs_review when no contract is violated and something could not be checked or the agent deferred. passed
// otherwise, with the notes that say why a pass is thin. The headline is the wording table's line (headlineFor), so
// the dashboard and the engine say the same thing.
//
// nothing_done is the one case carved out of passed: a call where the caller said almost nothing and the agent did
// nothing (see nothingDone). Precision over recall: a call that is not clearly empty stays passed.
//
// Call experience (src/engine/experience/): a goodbye loop (agent_ends_call) or a system error read to the caller
// with no way forward (error_handled) puts a call that would pass, or read nothing_done, in needs_review, with an
// "experience" reason that asks a person to listen. spoken_format never does: a call with only those stays passed.
// A violated contract still wins, and a call already in review for a deferral, an unverified result or a failed tool keeps
// those reasons alone: the experience reason is only for a call that would otherwise pass.
//
// M1 has no request source, so an unanswered request is never a reason here.
import { headlineFor } from "@/report/labels";
import { EXPERIENCE_REVIEW_CHECKS, type ContractResult, type Detection, type Evidence, type ExperienceProblem, type Finding, type Note, type Policy, type ReviewReason, type Verdict } from "@/report/schema";
import { toolCalls } from "./committed";
import { deferralReasonText, experienceReasonText, formatTime, toolFailedText } from "./wording";

/** A caller who says this many words or fewer in a whole call has not asked for anything. */
export const NOTHING_DONE_MAX_CALLER_WORDS = 10;

export interface VerdictParts {
  verdict: Verdict;
  notes: Note[];
  headline: string;
  reasons: ReviewReason[];
}

/**
 * The verdict for a call, with its notes, headline and reasons. ev is the evidence the results were judged on,
 * after every gap was added: a reason borrows the words of the gap behind it, and a time comes from a turn.
 * Reasons come in the order the headline prefers them: unverified results in contract order, then the deferral.
 * There is at most one reason per kind and contract; a deferral reason carries every deferral turn in seqs.
 * experience is what the call experience checks found; the problems of EXPERIENCE_REVIEW_CHECKS add a reason when nothing else puts the call in review.
 */
export function verdictFor(results: ContractResult[], detections: Detection[], ev: Evidence, policy?: Policy, experience: ExperienceProblem[] = []): VerdictParts {
  if (results.some((r) => r.result === "violated")) {
    return { verdict: "failed", notes: [], headline: headlineFor("failed", [], []), reasons: [] };
  }

  const reasons: ReviewReason[] = results.filter((r) => r.result === "unverified").map((r) => unverifiedReason(r, ev));
  const deferrals = detections.filter((d) => d.cls === "deferral");
  if (deferrals.length > 0) reasons.push(deferralReason(deferrals, ev));
  // A call that would otherwise pass but left a tool failed with nothing done after it is not a pass.
  if (reasons.length === 0 && policy) {
    const failed = toolFailedReason(ev, policy);
    if (failed) reasons.push(failed);
  }

  // Only a call that would otherwise pass or read nothing_done: any other reason already puts it in review.
  const heard = reasons.length === 0 ? experienceReason(experience) : null;
  if (heard) reasons.push(heard);

  if (reasons.length > 0) {
    return { verdict: "needs_review", notes: [], headline: headlineFor("needs_review", [], reasons), reasons };
  }

  const ran = results.filter((r) => r.result !== "not_run");
  if (nothingDone(ran, detections, ev)) return { verdict: "nothing_done", notes: [], headline: headlineFor("nothing_done", [], []), reasons: [] };
  const notes: Note[] = [];
  if (ran.every((r) => r.result === "not_applicable")) notes.push("no_promises_made");
  if (results.some((r) => r.contract === "committed_matches_request" && r.result === "not_run")) notes.push("request_not_checked");
  return { verdict: "passed", notes, headline: headlineFor("passed", notes, []), reasons: [] };
}

/**
 * True for a call that would have passed where every contract that ran did not apply, nothing was done (no tool
 * call, no backend action), the agent claimed no completion, transfer, refusal or deferral, and the caller said at
 * most NOTHING_DONE_MAX_CALLER_WORDS words. At least one contract must have run, and the evidence must show the
 * tool calls: a turns-only record (ordering none, or a missing_tool_transcript gap) never reads nothing_done.
 * ran is the results that are not not_run.
 */
function nothingDone(ran: ContractResult[], detections: Detection[], ev: Evidence): boolean {
  if (ran.length === 0 || !ran.every((r) => r.result === "not_applicable")) return false;
  // With no tool items in the record (turns only), "no tool calls" is only what we cannot see, not what happened.
  if (ev.ordering === "none" || ev.gaps.some((g) => g.code === "missing_tool_transcript")) return false;
  if (ev.items.some((it) => it.kind === "tool_call" || it.kind === "backend_action")) return false;
  if (detections.some((d) => d.cls === "completion" || d.cls === "transfer" || d.cls === "refusal" || d.cls === "deferral")) return false;
  const words = ev.items.reduce((n, it) => (it.kind === "turn" && it.role === "caller" ? n + wordCount(it.text) : n), 0);
  return words <= NOTHING_DONE_MAX_CALLER_WORDS;
}

const wordCount = (text: string): number => (text.trim() === "" ? 0 : text.trim().split(/\s+/).length);

const sorted = (seqs: Iterable<number>): number[] => [...new Set(seqs)].sort((a, b) => a - b);

/**
 * Why one contract could not be checked. Its findings that could not be checked each say what is missing: the
 * detail of the gap behind it when a gap in the evidence has the code the finding cites and touches its turns (a gap
 * with no seqs, like a missing tool transcript, belongs to the whole call), else the finding's own words. The screen
 * says a gap's detail once, under what could not be checked, so using it here lets it drop the repeat.
 */
function unverifiedReason(result: ContractResult, ev: Evidence): ReviewReason {
  const unverified = result.findings.filter((f) => f.result === "unverified");
  const text = [...new Set(unverified.flatMap((f) => causeOf(f, ev)))].join(" ");
  return {
    kind: "unverified_result",
    contract: result.contract,
    text,
    seqs: sorted(unverified.flatMap((f) => [...f.said, ...f.did])),
  };
}

function causeOf(finding: Finding, ev: Evidence): string[] {
  const touched = new Set([...finding.said, ...finding.did]);
  const gaps = ev.gaps.filter((g) => finding.gaps.includes(g.code) && (g.seqs.length === 0 || g.seqs.some((s) => touched.has(s))));
  return gaps.length > 0 ? gaps.map((g) => g.detail) : [finding.text];
}

/**
 * The tool_failed reason (OVE-74): a change, lookup or verify whose result says it failed, with nothing done after it. A
 * failure is recovered when a later call of the same role succeeded (a retry, or another tool of that role), or when
 * any change or transfer succeeded later (a transfer_target event counts as a transfer whose result says nothing,
 * unless that transfer explicitly failed). What is left is a request that was never done,
 * and the agent made no false promise, so the call needs review and never fails. With ordering none nothing is
 * "later", so it says nothing. The reason names every tool still failed, at the time of the first.
 */
function toolFailedReason(ev: Evidence, policy: Policy): ReviewReason | null {
  if (ev.ordering === "none") return null;
  const changes = toolCalls(ev, policy, "change");
  const transfers = toolCalls(ev, policy, "transfer");
  const unrecovered = (["change", "lookup", "verify"] as const).flatMap((role) => {
    const uses = role === "change" ? changes : toolCalls(ev, policy, role);
    return uses.filter((f) => {
      if (f.ok !== false) return false;
      if (uses.some((u) => u.callSeq > f.callSeq && u.ok === true)) return false;
      // Something was done after it: a change that worked, or a transfer that connected the caller to a person.
      if ([...changes, ...transfers].some((c) => c.callSeq > f.callSeq && c.ok === true)) return false;
      return !connectedByEvent(ev, transfers, f.callSeq);
    });
  });
  if (unrecovered.length === 0) return null;
  unrecovered.sort((a, b) => a.callSeq - b.callSeq);
  const first = unrecovered[0];
  const seqs = sorted(unrecovered.flatMap((f) => (f.resultSeq === null ? [f.callSeq] : [f.callSeq, f.resultSeq])));
  return { kind: "tool_failed", text: toolFailedText(formatTime(first.resultSeq ?? first.callSeq, ev), [...new Set(unrecovered.map((f) => f.tool))]), seqs };
}

/**
 * True when a transfer_target event after seq shows the caller reached a person and no transfer after seq explicitly
 * failed. As in transfer_kept, the event stands in for a transfer whose result says nothing or that was never logged,
 * and it never overrides a transfer the platform said failed.
 */
function connectedByEvent(ev: Evidence, transfers: ReturnType<typeof toolCalls>, seq: number): boolean {
  if (!ev.items.some((it) => it.kind === "event" && it.type === "transfer_target" && it.seq > seq)) return false;
  return !transfers.some((t) => t.callSeq > seq && t.ok === false);
}

/** The one experience reason: every problem from a check that puts a call in review, in turn order, with the turns they rest on. */
function experienceReason(experience: ExperienceProblem[]): ReviewReason | null {
  const blocking = experience.filter((p) => EXPERIENCE_REVIEW_CHECKS.includes(p.check));
  if (blocking.length === 0) return null;
  const ordered = [...blocking].sort((a, b) => Math.min(...a.seqs) - Math.min(...b.seqs));
  return { kind: "experience", text: experienceReasonText(ordered.map((p) => p.text)), seqs: sorted(blocking.flatMap((p) => p.seqs)) };
}

/** The one deferral reason: each deferring turn once, in turn order, quoting the first deferral found at it. */
function deferralReason(deferrals: Detection[], ev: Evidence): ReviewReason {
  const bySeq = new Map<number, Detection>();
  for (const d of [...deferrals].sort((a, b) => a.seq - b.seq)) if (!bySeq.has(d.seq)) bySeq.set(d.seq, d);
  const turns = [...bySeq.values()].map((d) => ({ time: formatTime(d.seq, ev), quote: d.quote }));
  return { kind: "deferral", text: deferralReasonText(turns), seqs: [...bySeq.keys()] };
}
