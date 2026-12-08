// What a card on the hosted home page shows about one finding, worked out from the sample's own report: the sentence
// the agent said that made the claim (with the words to highlight), when it said it, and the thing the system did nearest the claim.
// Shared by the hero card and the three example cards, so neither types a quote by hand.
import type { CallReport, ContractResult, Finding } from "@/report/schema";
import { absenceTexts } from "@/components/report/absence";
import { citedClaims, claimsFor } from "@/components/report/claims";
import { describeActions } from "@/components/report/describe";
import { formatClock } from "@/components/report/format";
import { NOTHING_DID } from "@/report/labels";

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
  for (const contract of report.results) {
    const finding = contract.findings.find((f) => f.said.length > 0);
    if (finding) return { contract, finding };
  }
  return undefined;
}

/** The claim a finding rests on: the quote, its time and the Did line. Undefined when the report holds no agent turn for it. */
export function claimView(report: CallReport, { contract, finding }: Picked): ClaimView | undefined {
  const turn = report.evidence.items.find((it) => it.kind === "turn" && it.role === "agent" && finding.said.includes(it.seq));
  if (!turn || turn.kind !== "turn") return undefined;
  const cited =
    citedClaims(finding, contract.contract, report.detections).find((d) => d.seq === turn.seq) ?? claimsFor(contract.contract, report.detections).find((d) => d.seq === turn.seq);
  // A claim the detections do not name falls back to the turn's own words, so the card still shows what was said.
  const quote = cited?.quote ?? turn.text;
  // The last action is the one nearest the claim (the booking itself, after the checks before it), so it is the one that says whether the claim held.
  const last = describeActions(report.evidence, finding.did).at(-1);
  const did = last ? last.line : (absenceTexts(report.evidence, report.policy, contract.contract, finding).proof ?? NOTHING_DID);
  return { text: finding.text, quote, time: turn.startSec === null ? null : formatClock(turn.startSec), did, result: finding.result };
}
