// The call detail screen for one report. It reads only the report it is given: the stored headline,
// the contract results, and the evidence the findings point into.
import type { CallReport, ContractResult, Result } from "@/report/schema";
import { CHECKING_REPORT, CONTRACT_TITLE, HEADING, capitalize, keptRowTitle, ruleCountLine } from "@/report/labels";
import { CallTimeline } from "./CallTimeline";
import { ContractSection } from "./ContractSection";
import { ExperienceSection } from "./ExperienceSection";
import { FoldRow } from "./FoldRow";
import { GapsSection } from "./GapsSection";
import { KeepProvider } from "./KeepAsTest";
import { OpenTarget } from "./OpenTarget";
import { ReportAside } from "./ReportAside";
import { answerOf } from "./answer";
import { ReasonsSection } from "./ReasonsSection";
import { ReportHeader } from "./ReportHeader";
import { Badge } from "./StatusBadge";

const OPEN: Result[] = ["violated", "unverified"];

/** Broken first, then unchecked. These are open on the page. */
function sortedForReading(results: ContractResult[]): ContractResult[] {
  return OPEN.flatMap((r) => results.filter((c) => c.result === r));
}

/** The rule names as a muted line: the first capitalised, the rest as they sit in a sentence. */
const titlesLine = (contracts: ContractResult[]): string => contracts.map((c, i) => (i === 0 ? capitalize(CONTRACT_TITLE[c.contract]) : CONTRACT_TITLE[c.contract])).join(", ");

/**
 * `keep` adds "Keep as a test" beside the verdict. Local mode only: the hosted demo never asks for it.
 * `narrow` is for a report that sits beside something else: one column at every width, with the next steps under the rules.
 * `provenance` is for a hosted sample: where the call came from, beside the verdict.
 */
export function CallReportView({ report, keep = false, narrow = false, provenance, edit, checking }: { report: CallReport; keep?: boolean; narrow?: boolean; provenance?: string; edit?: { changed: string; href: string }; checking?: { dueInSec?: number } }) {
  // Local mode shares one keep state across the page, so a rule's "How this was checked" can open the panel in the header.
  return keep ? (
    <KeepProvider report={report}>
      <ReportBody report={report} keep narrow={narrow} provenance={provenance} edit={edit} checking={checking} />
    </KeepProvider>
  ) : (
    <ReportBody report={report} keep={false} narrow={narrow} provenance={provenance} edit={edit} checking={checking} />
  );
}

function ReportBody({ report, keep, narrow, provenance, edit, checking }: { report: CallReport; keep: boolean; narrow: boolean; provenance?: string; edit?: { changed: string; href: string }; checking?: { dueInSec?: number } }) {
  // A call still being looked up on the schedule has no verdict, and the schedule rule is pending: it is shown as waiting, not by the
  // result of the first pass. The other rules and the call are the report as it stands.
  const results = checking ? report.results.filter((c) => c.contract !== "booked_on_schedule") : report.results;
  const shown = sortedForReading(results);
  const held = results.filter((c) => c.result === "passed");
  const notApplicable = results.filter((c) => c.result === "not_applicable");
  const answer = answerOf(report);
  const src = answer?.source;
  const leadReason = src?.kind === "reason" ? src.index : undefined;
  // The header, the rules, the aside and the call are grid items of one grid. At 1280 and wider the aside is the right
  // column, level with the verdict and sticky. Below that the order in the page is the reading order: the answer, the
  // rules, what to do next, then the call. The main column never changes width between calls.
  return (
    <div>
      <OpenTarget />
      <div className={narrow ? "space-y-12" : "max-w-[1040px] space-y-12 xl:grid xl:max-w-none xl:grid-cols-[minmax(0,1fr)_300px] xl:gap-x-14 xl:gap-y-12 xl:space-y-0"}>
        <div className="min-w-0 xl:col-start-1 xl:row-start-1">
          <ReportHeader report={report} keep={keep} provenance={provenance} edit={edit} checking={checking} />
        </div>
        <div className="min-w-0 space-y-12 xl:col-start-1 xl:row-start-2">
          {checking ? (
            <section aria-label={capitalize(CONTRACT_TITLE.booked_on_schedule)} data-pending-rule className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 border-y border-report-line py-3">
              <h2 className="min-w-0 flex-1 text-base font-medium">{capitalize(CONTRACT_TITLE.booked_on_schedule)}</h2>
              <Badge tone="muted" label={CHECKING_REPORT.badge} />
            </section>
          ) : (
            <>
              <ReasonsSection report={report} leadReason={leadReason} />
              <GapsSection report={report} saidInLead={leadReason === undefined ? undefined : report.reasons[leadReason].text} />
            </>
          )}
          {shown.length > 0 ? (
            <section aria-labelledby="rows-heading">
              <h2 id="rows-heading" className="mb-4 text-base font-semibold">
                {HEADING.rows}
              </h2>
              <div>
                {shown.map((c) => (
                  <ContractSection key={c.contract} contract={c} evidence={report.evidence} detections={report.detections} policy={report.policy} leadFinding={src?.kind === "finding" && src.contract === c.contract ? src.index : undefined} />
                ))}
              </div>
            </section>
          ) : null}
          {held.length > 0 || notApplicable.length > 0 || report.experience.ran.length > 0 ? (
            <section aria-label={HEADING.otherRules} className={`border-b border-report-line ${shown.length > 0 ? "-mt-6" : ""}`}>
              {held.length > 0 ? (
                <FoldRow title={keptRowTitle(held.length, shown.length > 0)} detail={titlesLine(held)}>
                  {held.map((c) => (
                    <ContractSection key={c.contract} contract={c} evidence={report.evidence} detections={report.detections} policy={report.policy} />
                  ))}
                </FoldRow>
              ) : null}
              {notApplicable.length > 0 ? <FoldRow title={ruleCountLine("not_applicable", notApplicable.length)} detail={titlesLine(notApplicable)} /> : null}
              <ExperienceSection report={report} />
            </section>
          ) : null}
        </div>
        <ReportAside report={report} narrow={narrow} checking={checking !== undefined} className={narrow ? "min-w-0" : "min-w-0 xl:sticky xl:top-6 xl:col-start-2 xl:row-span-3 xl:row-start-1 xl:max-h-[calc(100vh-3rem)] xl:self-start xl:overflow-y-auto"} />
        <div className="min-w-0 xl:col-start-1 xl:row-start-3">
          {/* The timeline links its marks to the rules, reasons and gaps shown above it. While checking only the rules in `results` are shown, so it is given only those. */}
          <CallTimeline report={checking ? { ...report, results, reasons: [], evidence: { ...report.evidence, gaps: [] } } : report} />
        </div>
      </div>
    </div>
  );
}
