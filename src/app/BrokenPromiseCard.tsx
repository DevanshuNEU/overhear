// The card beside the hosted headline: one real broken promise, in three short parts. The answer sentence, what the
// agent said (only the claim, with its time) and the first thing the system did. It is built from the sample's own
// report, so its words cannot drift from the report page. It holds no buttons: the buttons sit under the headline.
import type { CallReport } from "@/report/schema";
import { Badge, VERDICT_TONE } from "@/components/report/StatusBadge";
import { markQuotesReadable } from "@/components/report/highlight";
import { VERDICT_LABEL } from "@/report/labels";
import { claimView, firstBrokenFinding } from "./claimCard";
import { SAMPLE_WORDS } from "./sampleListWords";

export { firstBrokenFinding } from "./claimCard";

/** One labelled part of a card: "Said 2:01" over the words, or "Did" over the line. */
export function CardPart({ label, time, children }: { label: string; time?: string | null; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <p className="mb-1.5 text-[13px] font-medium text-report-muted">
        {label}
        {time ? <span className="ml-2 tabular-nums">{time}</span> : null}
      </p>
      <p className="break-words text-[15px] leading-relaxed">{children}</p>
    </div>
  );
}

export function BrokenPromiseCard({ report, edited = false }: { report: CallReport; edited?: boolean }) {
  const label = edited ? SAMPLE_WORDS.cardLabelEdited : SAMPLE_WORDS.cardLabel;
  const broken = firstBrokenFinding(report);
  const view = broken ? claimView(report, broken) : undefined;
  if (!view) return null;
  return (
    <section aria-label={label} className="min-w-0 rounded-md border border-report-line-strong bg-report-surface p-5 sm:p-6">
      <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1">
        <Badge tone={VERDICT_TONE[report.verdict]} label={VERDICT_LABEL[report.verdict]} />
        <p className="text-[13px] text-report-muted">{label}</p>
      </div>
      <p className="max-w-[48ch] text-lg font-semibold leading-snug">{view.text}</p>
      <div className="mt-5 grid gap-5 sm:grid-cols-2 sm:gap-0 sm:[&>*:first-child]:pr-6 sm:[&>*:last-child]:border-l sm:[&>*:last-child]:border-report-line sm:[&>*:last-child]:pl-6">
        <CardPart label={SAMPLE_WORDS.said} time={view.time}>
          {markQuotesReadable(view.quote, [view.quote], "bg-report-critical-mark")}
        </CardPart>
        <CardPart label={SAMPLE_WORDS.did}>{view.did}</CardPart>
      </div>
    </section>
  );
}
