// "How this was checked": the source file of each check, and the steps the code took on one finding. The steps use
// only what the report already holds for the finding: the claim's time and quoted words, the actions it cites, the
// tools of the call, when the call ended and the result. Words live in labels.ts and the helpers the Said and Did
// lanes use, so the popover never says a thing the page does not.
import type { ContractId, Detection, Evidence, Finding, Policy, Result } from "@/report/schema";
import {
  CLAIM_FOUND,
  CLAIM_FOUND_ANY,
  CLAIM_FOUND_SYNTAX,
  CONTRACT_TITLE,
  HOW_STEP,
  NOTHING_COMMITTED,
  NOTHING_DID,
  RESULT_LABEL,
  capitalize,
  comparedLine,
  fieldStatusLabel,
} from "@/report/labels";
import { absenceTexts, claimTurn } from "./absence";
import { citedClaims } from "./claims";
import { describeActions } from "./describe";
import { formatClock, shortened } from "./format";

/** Where the checks live in the public repository. */
export const REPO_BLOB = "https://github.com/DevanshuNEU/overhear/blob/master/";

/**
 * The source file of each check. The request check has no code of its own yet: the engine lists it as not run, in
 * check.ts, so that is the file the link names.
 */
export const CODE_PATH: Record<ContractId, string> = {
  promise_backed: "src/engine/contracts/promise-backed.ts",
  verified_before_change: "src/engine/contracts/verified-before-change.ts",
  spoken_matches_committed: "src/engine/contracts/spoken-matches-committed.ts",
  transfer_kept: "src/engine/contracts/transfer-kept.ts",
  committed_matches_request: "src/engine/check.ts",
  // Until the contract has its own file (OVE-113), it points at check.ts like the request check.
  booked_on_schedule: "src/engine/check.ts",
};

export const codeUrl = (contract: ContractId): string => `${REPO_BLOB}${CODE_PATH[contract]}`;

export type CheckStep = { time: string | null; text: string };
export type CheckTrace = {
  steps: CheckStep[];
  result: Result;
  /** The engine's own sentence about what it could not settle, for a finding it could not check. */
  missing: string | null;
};

const list = (items: string[]) => items.join(", ");

/** The steps the code took on one finding, in order, and how it came out. */
export function traceOf(args: { finding: Finding; evidence: Evidence; detections: Detection[]; contract: ContractId; policy?: Policy }): CheckTrace {
  const { finding, evidence, detections, contract, policy } = args;
  const steps: CheckStep[] = [];
  const claim = claimTurn(evidence, finding);
  const clock = claim && claim.startSec !== null ? formatClock(claim.startSec) : null;
  const cited = citedClaims(finding, contract, detections).filter((d) => claim !== null && d.seq === claim.seq);
  const didLines = describeActions(evidence, finding.did).map((e) => e.line);
  const { proof, tools } = absenceTexts(evidence, policy, contract, finding);
  // A tool command read out loud is wrong whatever the call did, so nothing is looked up for it.
  const readAloud = contract === "transfer_kept" && cited.some((d) => d.cls === "tool_syntax");

  // A confirmation is judged against a change that came before it, so that change is the first thing found.
  if (contract === "spoken_matches_committed" && didLines.length > 0) steps.push({ time: null, text: HOW_STEP.changeFound(list(didLines)) });

  if (claim) {
    const found = readAloud ? CLAIM_FOUND_SYNTAX : (CLAIM_FOUND[contract] ?? CLAIM_FOUND_ANY);
    steps.push({ time: clock, text: HOW_STEP.claim(found, cited[0] ? shortened(cited[0].quote, 160) : null) });
  }

  // What the record shows when nothing matching was found: the proof line where it holds, and the tools the call used.
  const absent = [proof ?? NOTHING_DID, tools].filter((t) => t !== null).join(" ");
  const lookup = (look: string, nothing: string) => steps.push({ time: null, text: didLines.length > 0 ? HOW_STEP.found(look, list(didLines)) : `${look} ${nothing}` });
  if (contract === "transfer_kept" && !readAloud) lookup(HOW_STEP.lookFor.transfer, absent);
  else if (contract === "promise_backed") lookup(HOW_STEP.lookFor.change, absent);
  else if (contract === "verified_before_change") {
    // The engine cites the identity check (when there is one) and then the change it guarded, the last thing in the finding's actions.
    const change = didLines.at(-1);
    const checks = didLines.slice(0, -1);
    if (change !== undefined) steps.push({ time: null, text: HOW_STEP.guardedChange(change) });
    steps.push({ time: null, text: checks.length > 0 ? HOW_STEP.found(HOW_STEP.lookFor.identity, list(checks)) : `${HOW_STEP.lookFor.identity} ${NOTHING_DID}` });
  }
  else if (contract === "spoken_matches_committed" || contract === "committed_matches_request") steps.push({ time: null, text: HOW_STEP.compared[contract] });
  for (const f of finding.fields) {
    steps.push({ time: null, text: HOW_STEP.field(capitalize(f.field), comparedLine(f.from, f.values), f.committed ?? NOTHING_COMMITTED, fieldStatusLabel(f)) });
  }

  // Said only where the record bears it out: no transfer came after the claim, and the call has an end time.
  const ended = evidence.callFields.duration_ms;
  if (contract === "transfer_kept" && !readAloud && didLines.length === 0 && proof !== null && ended !== undefined && Number.isFinite(ended) && ended >= 0) {
    steps.push({ time: formatClock(ended / 1000), text: HOW_STEP.endedNoTransfer });
  }

  return { steps, result: finding.result, missing: finding.result === "unverified" ? finding.text : null };
}

/** "2:01" or "1:02:03" as seconds, for putting steps in time order. */
function clockSeconds(clock: string): number {
  return clock.split(":").reduce((n, part) => n * 60 + Number(part), 0);
}

/**
 * The steps of every finding of one rule, in time order. A step with no time of its own (a lookup, a comparison) takes the
 * time of the step before it in its finding (or, before any, the finding's first timed step), so it stays next to the claim it belongs to. Equal times keep the finding order,
 * and a step that two findings say in the same words, such as the call ending, is said once. The engine's sentence about what
 * it could not settle is said once per distinct sentence.
 */
export function mergedTrace(args: { findings: Finding[]; evidence: Evidence; detections: Detection[]; contract: ContractId; policy?: Policy; result: Result }): CheckTrace {
  const { findings, result, ...rest } = args;
  const rows = findings.flatMap((finding, f) => {
    const steps = traceOf({ finding, ...rest }).steps;
    // Steps before the first timed one (the change a confirmation is judged against) take that step's time, so they stay with their own finding.
    const firstTimed = steps.find((s) => s.time !== null);
    let at = firstTimed?.time ? clockSeconds(firstTimed.time) : -1;
    return steps.map((step, i) => {
      if (step.time !== null) at = clockSeconds(step.time);
      return { step, at, f, i };
    });
  });
  rows.sort((a, b) => a.at - b.at || a.f - b.f || a.i - b.i);
  const seen = new Set<string>();
  const steps = rows
    .map((r) => r.step)
    .filter((s) => {
      const key = `${s.time}|${s.text}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  const missing = [...new Set(findings.flatMap((finding) => (finding.result === "unverified" ? [finding.text] : [])))];
  return { steps, result, missing: missing.length > 0 ? missing.join(" ") : null };
}

/** The rule's title as the finding shows it. */
export const ruleTitle = (contract: ContractId): string => capitalize(CONTRACT_TITLE[contract]);
export const resultWord = (result: Result): string => RESULT_LABEL[result];
