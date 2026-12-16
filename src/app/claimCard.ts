// What a card on the hosted home page shows about one finding, worked out from the sample's own report: the sentence
// the agent said that made the claim (with the words to highlight), when it said it, and the thing the system did nearest the claim.
// Shared by the hero card and the three example cards, so neither types a quote by hand.
import { policyZone } from "@/lib/zone-label";
import type { CallReport, ContractResult, Finding, Policy } from "@/report/schema";
import { absenceTexts } from "@/components/report/absence";
import { citedClaims, claimsFor } from "@/components/report/claims";
import { describeActions } from "@/components/report/describe";
import { formatClock } from "@/components/report/format";
import { NOTHING_DID, plainCodes, plainError, unknownErrorWords } from "@/report/labels";
import { SAMPLE_WORDS } from "./sampleListWords";

export type ClaimView = {
  /** The finding's own sentence, as the report writes it. */
  text: string;
  /** The words the agent said that made the claim, never the whole turn. */
  quote: string;
  /** When the agent said it, as m:ss, or null when the record has no time. */
  time: string | null;
  /** The thing the system did nearest the claim, or the proof that it did nothing. */
  did: string;
  result: Finding["result"];
};

type Picked = { contract: ContractResult; finding: Finding };

/** The first finding in the report that broke a promise, with the contract it came from. */
export function firstBrokenFinding(report: CallReport): Picked | undefined {
  for (const contract of report.results) {
    const finding = contract.findings.find((f) => f.result === "violated");
    if (finding) return { contract, finding };
  }
  return undefined;
}

/** The first finding that rests on something the agent said: for a call where nothing broke, the promise the booking backed. */
export function firstSpokenFinding(report: CallReport): Picked | undefined {
  // One that compared fields says more (the date, the time, the doctor) than one that only saw the tool succeed.
  for (const withFields of [true, false]) {
    for (const contract of report.results) {
      const finding = contract.findings.find((f) => f.said.length > 0 && (!withFields || f.fields.length > 0));
      if (finding) return { contract, finding };
    }
  }
  return undefined;
}

type Evidence = CallReport["evidence"];

/** The tool a result belongs to: the call with the same id, wherever it sits in the record. */
function toolNameOf(evidence: Evidence, id: string): string | undefined {
  const call = evidence.items.find((it) => it.kind === "tool_call" && it.id === id);
  return call && call.kind === "tool_call" ? call.name : undefined;
}

/** The error a failed tool gave, as its own code or message. Undefined when the result holds neither. */
function errorOf(payload: unknown): string | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const rec = payload as Record<string, unknown>;
  for (const key of ["error", "message", "reason"]) if (typeof rec[key] === "string" && rec[key]) return rec[key] as string;
  return undefined;
}

/** Values in a sentence: "a", "a and b", "a, b and c". */
function joined(values: string[]): string {
  return values.length <= 1 ? (values[0] ?? "") : `${values.slice(0, -1).join(", ")} and ${values.at(-1)}`;
}

/**
 * The Did line that says the decisive fact, in this order:
 *  1. a field differs: the committed values of the fields that differ, worded for the kind of change ("Booked 2:00 PM.",
 *     "Cancelled 2:00 PM."), or "Saved" when the policy names no kind;
 *  2. the tool the finding rests on failed: what it answered ("book_appointment failed: “slot_taken”.");
 *  3. a passed finding: the tool succeeded, for the same fields, or "before that" when no field was compared.
 * Undefined when none applies, so the caller keeps its plain line.
 */
/** The kind of the last change the finding cites, from the policy's tool roles. Undefined when the policy doesn't name one. */
function changeKindOf(evidence: Evidence, finding: Finding, policy: Policy | undefined): keyof typeof SAMPLE_WORDS.committed | undefined {
  if (!policy) return undefined;
  const names = evidence.items.flatMap((it) =>
    !finding.did.includes(it.seq) ? [] : it.kind === "tool_call" ? [it.name] : it.kind === "tool_result" ? [toolNameOf(evidence, it.id)] : it.kind === "backend_action" ? [it.tool] : [],
  );
  const kinds = names.flatMap((n) => {
    const tool = n === undefined ? undefined : policy.tools[n];
    return tool?.role === "change" && tool.kind ? [tool.kind] : [];
  });
  return kinds.at(-1);
}

export function decisiveDid(evidence: Evidence, finding: Finding, policy?: Policy): string | undefined {
  const differing = finding.fields.filter((f) => f.status === "differs" && f.committed !== null);
  if (differing.length > 0) {
    const [a, b] = differing;
    const values = differing.map((f) => f.committed as string);
    const dateAndTime = differing.length === 2 && a.type === "date" && b.type === "time";
    const verb = SAMPLE_WORDS.committed[changeKindOf(evidence, finding, policy) ?? "unknown"];
    return `${verb} ${dateAndTime ? `${values[0]} at ${values[1]}` : joined(values)}.`;
  }
  const results = evidence.items.flatMap((it) => (it.kind === "tool_result" && finding.did.includes(it.seq) ? [it] : []));
  const failed = results.filter((r) => r.ok === false).at(-1);
  if (failed) {
    const tool = toolNameOf(evidence, failed.id) ?? SAMPLE_WORDS.theTool;
    const raw = errorOf(failed.payload);
    const error = raw ? plainError(raw) : undefined;
    // The fallback is ours, not the tool's words, so it is not put in quotes.
    return error === undefined ? `${tool} failed.` : error === unknownErrorWords() ? `${tool} failed: ${error}.` : `${tool} failed: \u201c${error}\u201d.`;
  }
  const ok = results.filter((r) => r.ok === true && toolNameOf(evidence, r.id)).at(-1);
  if (finding.result === "passed" && ok) {
    const tool = toolNameOf(evidence, ok.id) as string;
    const matched = finding.fields.filter((f) => f.status === "match");
    if (finding.fields.length > 0 && matched.length === finding.fields.length) {
      return `${tool} succeeded, for the same ${joined(matched.map((f) => SAMPLE_WORDS.fieldWord[f.field] ?? f.field))}.`;
    }
    if (finding.fields.length === 0) return `${tool} succeeded before that.`;
  }
  return undefined;
}

/** The claim a finding rests on: the quote, its time and the Did line. Undefined when the report holds no agent turn for it. */
export function claimView(report: CallReport, { contract, finding }: Picked, opts: { decisive?: boolean } = {}): ClaimView | undefined {
  const turn = report.evidence.items.find((it) => it.kind === "turn" && it.role === "agent" && finding.said.includes(it.seq));
  if (!turn || turn.kind !== "turn") return undefined;
  const cited =
    citedClaims(finding, contract.contract, report.detections).find((d) => d.seq === turn.seq) ?? claimsFor(contract.contract, report.detections).find((d) => d.seq === turn.seq);
  // A claim the detections do not name falls back to the turn's own words, so the card still shows what was said.
  const quote = cited?.quote ?? turn.text;
  // The last action is the one nearest the claim (the booking itself, after the checks before it), so it is the one that says whether the claim held.
  const last = describeActions(report.evidence, finding.did, policyZone(report.policy)).at(-1);
  const did = (opts.decisive ? decisiveDid(report.evidence, finding, report.policy) : undefined) ?? (last ? last.line : (absenceTexts(report.evidence, report.policy, contract.contract, finding).proof ?? NOTHING_DID));
  return { text: plainCodes(finding.text), quote, time: turn.startSec === null ? null : formatClock(turn.startSec), did, result: finding.result };
}

/** Whether a report is the September 23 call where the agent promised a transfer it never made: the call at the top of the hosted page. Read from the report and its start time, so the line that points at it stays true. */
export function isSeptemberTransfer(report: CallReport, startedAt: number): boolean {
  const day = new Date(startedAt);
  const september23 = day.getUTCFullYear() === 2026 && day.getUTCMonth() === 8 && day.getUTCDate() === 23;
  return september23 && report.results.some((c) => c.contract === "transfer_kept" && c.findings.some((f) => f.result === "violated"));
}
