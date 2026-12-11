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
// A request not done (request_not_done): the caller asked to book, cancel or reschedule (detect-request.ts, no model),
// no change of that kind worked and no transfer reached a person. A call that would otherwise pass, or read nothing_done,
// goes to needs_review, never failed. A failed tool, a deferral or an unverified result keeps its own reason alone. A
// refusal the agent stated does not settle it: the reason says the agent said it couldn't. A record that cannot show what was done (ordering none, a missing tool
// transcript, a tool the policy does not name, no policy) says nothing. When every lookup came back empty, the reason
// says the agent found no openings.
//
// M1 has no request source, so an unanswered request is never a reason here.
import { headlineFor } from "@/report/labels";
import { EXPERIENCE_REVIEW_CHECKS, type ContractResult, type Detection, type Evidence, type ExperienceProblem, type Finding, type Note, type Policy, type ReviewReason, type Verdict } from "@/report/schema";
import { toolCalls } from "./committed";
import { callerRequests, refusalsFor, type CallerRequest, type RequestKind } from "./detect-request";
import { toolPolicy } from "./policy";
import { deferralReasonText, experienceReasonText, formatTime, requestNotDoneText, toolFailedText } from "./wording";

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
  // A call that would otherwise pass but left a tool failed with nothing done after it is not a pass. Nor is one where
  // the caller asked for a change and none was made: a failed tool is the stronger reason and says it alone.
  if (reasons.length === 0 && policy) {
    const found = toolFailedReason(ev, policy) ?? requestNotDoneReason(detections, ev, policy);
    if (found) reasons.push(found);
  }

  // Only a call that would otherwise pass or read nothing_done: any other reason already puts it in review. A request
  // not done is no other reason: what the caller heard is worth saying beside it.
  const heard = reasons.every((r) => r.kind === "request_not_done") ? experienceReason(experience) : null;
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

/** Tools that end the call or hand it back: calling one is not doing the caller's request, and not a tool we can't read. */
const HARMLESS_TOOL = /^(?:end|hang)[_ -]?(?:up|call)$/i;

/** True for a lookup answer that is a list with nothing in it: `[]`, or an object whose lists are all empty ({"slots": []}). */
function foundNothing(payload: unknown): boolean {
  if (Array.isArray(payload)) return payload.length === 0;
  if (payload === null || typeof payload !== "object") return false;
  const lists = Object.values(payload).filter(Array.isArray);
  return lists.length > 0 && lists.every((l) => l.length === 0);
}

/**
 * The request_not_done reason: the caller asked to book, cancel or reschedule, and no change of that kind worked and
 * no transfer connected them to a person. A reschedule settles a booking or a cancellation, and a move is settled by
 * any change but an update; a change whose tool has no kind settles any ask. The reason says nothing when the record
 * cannot show what was done (ordering none, a missing tool transcript, a call to a tool the policy does not name that
 * may have made the change) and when the caller took the request back. A deferral has its own reason. A refusal the
 * agent stated (scoped to the kind it names, or to every kind when it names none) does not settle the request: the text
 * says the agent said it couldn't, and the reason rests on the refusing turn too. It is never a failure: the agent promised nothing it did not do.
 * When every lookup that worked came back empty, the text says the agent found no openings.
 */
function requestNotDoneReason(detections: Detection[], ev: Evidence, policy: Policy): ReviewReason | null {
  const open = unsettledRequests(ev, policy);
  if (!open) return null;
  const { asked, kinds } = open;

  const lookups = toolCalls(ev, policy, "lookup").filter((l) => l.ok === true);
  const empty = lookups.length > 0 && lookups.every((l) => foundNothing(l.result));
  const refusing = detections.filter((d) => d.cls === "refusal");
  const refusedBy = (k: RequestKind) => refusalsFor(asked, refusing, k);
  const refused = (k: RequestKind): boolean => refusedBy(k).length > 0;
  const mentions = (k: RequestKind): boolean => empty && k !== "cancel" && !refused(k);
  const lookupSeqs = kinds.some(mentions) ? lookups.flatMap((l) => (l.resultSeq === null ? [l.callSeq] : [l.callSeq, l.resultSeq])) : [];
  const refusalSeqs = kinds.flatMap((k) => refusedBy(k).map((d) => d.seq));
  const seqs = sorted([...asked.filter((r) => kinds.includes(r.kind)).map((r) => r.seq), ...lookupSeqs, ...refusalSeqs]);
  return { kind: "request_not_done", text: requestNotDoneText(kinds.map((kind) => ({ kind, foundNothing: mentions(kind), refused: refused(kind) }))), seqs };
}

/**
 * The caller's requests that nothing settled, with the kinds still open, or null when there are none or the record
 * cannot say. A change settles a request only when it worked and is not a hold on a slot, which is not a booking.
 * The front desk line reads the same answer, so a request that was done is left out of both.
 */
export function unsettledRequests(ev: Evidence, policy: Policy): { asked: CallerRequest[]; kinds: RequestKind[] } | null {
  if (ev.ordering === "none" || ev.gaps.some((g) => g.code === "missing_tool_transcript")) return null;
  const asked = callerRequests(ev);
  if (asked.length === 0) return null;
  const unknown = ev.items.some((it) => it.kind === "tool_call" && toolPolicy(policy, it.name) === undefined && !HARMLESS_TOOL.test(it.name));
  if (unknown) return null;

  const changes = toolCalls(ev, policy, "change").filter((c) => c.ok === true && toolPolicy(policy, c.tool)?.hold !== true);
  const transfers = toolCalls(ev, policy, "transfer");
  if (transfers.some((t) => t.ok === true) || connectedByEvent(ev, transfers, 0)) return null;

  const settled = (kind: RequestKind): boolean =>
    changes.some((c) => (kind === "reschedule" ? c.kind !== "update" : c.kind === undefined || c.kind === kind || c.kind === "reschedule"));
  const kinds = [...new Set(asked.map((r) => r.kind))].filter((k) => !settled(k));
  return kinds.length === 0 ? null : { asked, kinds };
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
