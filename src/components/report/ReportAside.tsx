// The column beside the answer: what to do next, then a small list of the call's details. On a phone or a tablet it
// sits after the rules and before the transcript, and the details are a disclosure named Call details.
import { ChevronRight } from "lucide-react";
import type { CallReport } from "@/report/schema";
import { DETAILS_LABEL, FACT_LABEL, KEY_FACTS_LABEL, PLATFORM_LABEL, evidenceFact, formatDuration } from "@/report/labels";
import { CopyId } from "./CopyId";
import { NextSteps } from "./NextSteps";
import { formatStarted, reportZone } from "./format";
import { nextStepsOf } from "./stepsOf";

function details(report: CallReport): { label: string; value: string }[] {
  const { evidence } = report;
  const started = evidence.callStartMs === null ? null : formatStarted(evidence.callStartMs, reportZone(report));
  const list = [
    { label: FACT_LABEL.platform, value: PLATFORM_LABEL[report.platform] },
    Number.isFinite(evidence.callFields.duration_ms) && (evidence.callFields.duration_ms ?? -1) >= 0 ? { label: FACT_LABEL.length, value: formatDuration(evidence.callFields.duration_ms ?? 0) } : null,
    started ? { label: FACT_LABEL.started, value: started } : null,
    { label: FACT_LABEL.evidence, value: evidenceFact(evidence.tier, evidence.gaps.length, evidence.items.some((i) => i.kind === "schedule_read" && i.outcome !== "could_not_read")) },
  ];
  return list.filter((f): f is { label: string; value: string } => f !== null);
}

function DetailsList({ report }: { report: CallReport }) {
  return (
    <dl aria-label={KEY_FACTS_LABEL} className="space-y-3 text-sm">
      {details(report).map((f) => (
        <div key={f.label} className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-3">
          <dt className="text-report-muted">{f.label}</dt>
          <dd className="tabular-nums [overflow-wrap:anywhere]">{f.value}</dd>
        </div>
      ))}
      <div className="grid grid-cols-[5.5rem_minmax(0,1fr)] items-center gap-x-3">
        <dt className="text-report-muted">{FACT_LABEL.callId}</dt>
        <dd className="min-w-0">
          <CopyId value={report.callId} asId />
        </dd>
      </div>
    </dl>
  );
}

/** `narrow`: one column at every width, so the details are always the disclosure. */
export function ReportAside({ report, narrow = false, className = "", checking = false }: { report: CallReport; narrow?: boolean; className?: string; checking?: boolean }) {
  // The next steps follow from the verdict, so a call still being checked has none yet.
  const hasSteps = !checking && nextStepsOf(report).length > 0;
  return (
    <aside aria-labelledby={hasSteps ? "next-heading" : undefined} aria-label={hasSteps ? undefined : DETAILS_LABEL} className={className}>
      {checking ? null : <NextSteps report={report} />}
      {narrow ? null : (
        <div className={`hidden xl:block ${hasSteps ? "mt-8 border-t border-report-line pt-6" : ""}`}>
          <DetailsList report={report} />
        </div>
      )}
      <details className={`group border-t border-report-line ${narrow ? "mt-8" : "mt-8 xl:hidden"}`}>
        <summary className="flex min-h-11 cursor-pointer list-none items-center gap-3 rounded-md py-3 text-base font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent [&::-webkit-details-marker]:hidden">
          <ChevronRight aria-hidden className="size-4 shrink-0 text-report-muted transition-transform group-open:rotate-90 motion-reduce:transition-none" />
          {DETAILS_LABEL}
        </summary>
        <div className="pb-4 pl-7">
          <DetailsList report={report} />
        </div>
      </details>
    </aside>
  );
}
