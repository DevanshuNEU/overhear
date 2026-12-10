// One contract and its findings. A broken or unchecked contract is open on the page; one that held
// is a single line that opens on request.
import { useId } from "react";
import { ChevronRight } from "lucide-react";
import type { ContractResult, Detection, Evidence, Policy } from "@/report/schema";
import { CONTRACT_TITLE, SEE_GAPS, capitalize } from "@/report/labels";
import { isScheduleGap } from "./absence";
import { FindingBlock } from "./FindingBlock";
import { HowChecked } from "./HowChecked";
import { ResultBadge } from "./StatusBadge";
import { contractAnchor, findingAnchor } from "./threads";

export function ContractSection({
  contract,
  evidence,
  detections,
  policy,
  leadFinding,
}: {
  contract: ContractResult;
  evidence: Evidence;
  detections: Detection[];
  policy?: Policy;
  /** The finding whose sentence the lead above has already said, if it is in this rule. */
  leadFinding?: number;
}) {
  const id = useId();
  const title = capitalize(CONTRACT_TITLE[contract.contract]);
  const findings = (
    <>
      <div className="divide-y divide-report-line">
        {contract.findings.map((f, i) => (
          <FindingBlock key={i} finding={f} evidence={evidence} detections={detections} contract={contract.contract} policy={policy} anchor={findingAnchor(contract.contract, i)} hideText={leadFinding === i} />
        ))}
      </div>
      {/* One for the rule, after its last finding, with the steps of all of them. */}
      {contract.findings.length > 0 ? <HowChecked findings={contract.findings} result={contract.result} evidence={evidence} detections={detections} contract={contract.contract} policy={policy} /> : null}
    </>
  );

  if (contract.result === "passed") {
    return (
      <section id={contractAnchor(contract.contract)} aria-labelledby={id} className="scroll-mt-6 border-t border-report-line">
        {/* A summary is a button, and some screen readers drop a heading inside it from heading navigation, so
            the heading sits outside for the outline and the summary shows the same title. */}
        <h3 id={id} className="sr-only">
          {title}
        </h3>
        <details className="group">
          <summary className="flex min-h-11 cursor-pointer list-none items-center gap-3 rounded-md py-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent [&::-webkit-details-marker]:hidden">
            <ChevronRight aria-hidden className="size-4 shrink-0 text-report-muted transition-transform group-open:rotate-90 motion-reduce:transition-none" />
            <span className="min-w-0 flex-1 text-base font-medium">{title}</span>
            <ResultBadge result={contract.result} />
          </summary>
          <div className="pb-6 pl-7">{findings}</div>
        </details>
      </section>
    );
  }

  return (
    <section id={contractAnchor(contract.contract)} aria-labelledby={id} className="scroll-mt-6 border-t border-report-line pb-8 pt-6">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h3 id={id} className="min-w-0 text-xl font-semibold tracking-[-0.01em]">
          {title}
        </h3>
        <ResultBadge result={contract.result} />
      </div>
      {contract.result === "unverified" && evidence.gaps.some((g) => contract.contract === "booked_on_schedule" || !isScheduleGap(g.code)) ? (
        <p className="-mt-2 mb-5 text-sm">
          <a href="#gaps" className="text-report-warning underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent">
            {SEE_GAPS}
          </a>
        </p>
      ) : null}
      {findings}
    </section>
  );
}
