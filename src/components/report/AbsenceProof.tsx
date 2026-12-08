// The Did lane when a finding rests on something the system did not do. It says what the record shows:
// that no tool of the right kind was called, and which tools the call did use. It claims an absence only
// when the record can bear it out (absence.ts), and otherwise falls back to a plain statement and says no more.
import type { ContractId, Evidence, Finding, Policy } from "@/report/schema";
import { NOTHING_DID } from "@/report/labels";
import { absenceTexts } from "./absence";

export function AbsenceProof({ evidence, policy, contract, finding }: { evidence: Evidence; policy?: Policy; contract: ContractId; finding: Finding }) {
  const { proof, tools } = absenceTexts(evidence, policy, contract, finding);
  return (
    <div className="space-y-1.5 text-[15px] text-report-ink-2">
      <p>{proof ?? NOTHING_DID}</p>
      {tools ? <p>{tools}</p> : null}
    </div>
  );
}
