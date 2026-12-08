// The card under the hosted headline: one real broken promise, shown the way the report shows it, with the way into the
// whole report. It is built from the sample's own report, so its words and highlights cannot drift from the report page.
import Link from "next/link";
import type { CallReport, ContractResult, Finding } from "@/report/schema";
import { FindingBlock } from "@/components/report/FindingBlock";
import { Badge, VERDICT_TONE } from "@/components/report/StatusBadge";
import { VERDICT_LABEL } from "@/report/labels";
import { SAMPLE_WORDS } from "./sampleListWords";

const FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent";

/** The first finding in the report that broke a promise, with the contract it came from. */
export function firstBrokenFinding(report: CallReport): { contract: ContractResult; finding: Finding } | undefined {
  for (const contract of report.results) {
    const finding = contract.findings.find((f) => f.result === "violated");
    if (finding) return { contract, finding };
  }
  return undefined;
}

export function BrokenPromiseCard({ report }: { report: CallReport }) {
  const broken = firstBrokenFinding(report);
  if (!broken) return null;
  return (
    <section aria-label={SAMPLE_WORDS.cardLabel} className="mt-8 min-w-0 rounded-md lg:mt-0 border border-report-line-strong bg-report-surface p-4 sm:p-5">
      <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1">
        <Badge tone={VERDICT_TONE[report.verdict]} label={VERDICT_LABEL[report.verdict]} />
        <p className="text-[13px] text-report-muted">{SAMPLE_WORDS.cardLabel}</p>
      </div>
      <FindingBlock finding={broken.finding} evidence={report.evidence} detections={report.detections} contract={broken.contract.contract} policy={report.policy} hideShowInCall hideWholeTurn />
      <div className="mt-5 flex flex-col gap-3 sm:flex-row sm:items-center sm:gap-5">
        <Link
          href={`/reports/${report.callId}`}
          className={`inline-flex min-h-11 items-center justify-center rounded-md bg-report-accent px-4 text-sm font-semibold text-white hover:bg-report-accent/90 ${FOCUS}`}
        >
          {SAMPLE_WORDS.cardSeeReport}
        </Link>
        <a href="#call" className={`inline-flex min-h-11 items-center rounded-md text-sm font-medium text-report-accent underline-offset-2 hover:underline ${FOCUS}`}>
          {SAMPLE_WORDS.cardOrCall}
        </a>
      </div>
    </section>
  );
}
