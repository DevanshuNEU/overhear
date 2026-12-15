// The answer: the verdict, where a hosted sample came from, the one sentence, and the scope line that says how many
// rules the code held the call to. The call's facts sit in the aside (ReportAside), not here.
import Link from "next/link";
import type { CallReport } from "@/report/schema";
import { plainCodes, EDIT_CHANGED, EDIT_SOURCE_LINK, PATIENT_STRIP_LABEL, SCOPE_NONE, SCOPE_NONE_REVIEW, SCOPE_REQUEST_NOT_CHECKED, STRIP_LABEL, TODO_HEADING, scopeLead, scopeOf } from "@/report/labels";
import { answerOf } from "./answer";
import { CheckingBanner } from "./CheckingBanner";
import { patientStripOf, whatToDoOf } from "./frontDesk";
import { KeepAction, KeepPanel } from "./KeepAsTest";
import { VerdictBadge } from "./StatusBadge";

/** A Nothing done headline says the verdict first and the reason after it, so the reason is set back in muted type. */
function QuietHeadline({ text }: { text: string }) {
  const cut = text.indexOf(". ");
  if (cut === -1) return <span data-headline>{text}</span>;
  return (
    <span data-headline>
      {text.slice(0, cut + 1)} <span data-headline-rest className="text-report-muted">{text.slice(cut + 2)}</span>
    </span>
  );
}

/** The one line for the front desk, set apart from the headline by its label and a hairline on the left. */
function WhatToDo({ report }: { report: CallReport }) {
  return (
    <section data-todo aria-labelledby="todo-heading" className="mt-5 max-w-[62ch] border-l-2 border-report-line-strong pl-4">
      <h2 id="todo-heading" className="text-[13px] font-medium text-report-muted">
        {TODO_HEADING}
      </h2>
      <p className="mt-0.5 text-[17px] font-medium leading-snug text-report-ink">{whatToDoOf(report)}</p>
    </section>
  );
}

/** Who the call was with, when it happened and what it was about. A fact the record does not hold is left out. */
function PatientStrip({ report }: { report: CallReport }) {
  const strip = patientStripOf(report);
  const facts = [
    strip.patient ? { label: STRIP_LABEL.patient, value: strip.patient } : null,
    strip.when ? { label: STRIP_LABEL.when, value: strip.when } : null,
    strip.about ? { label: STRIP_LABEL.about, value: strip.about } : null,
  ].filter((f): f is { label: string; value: string } => f !== null);
  if (facts.length === 0) return null;
  return (
    <dl data-strip aria-label={PATIENT_STRIP_LABEL} className="mt-4 flex max-w-[62ch] flex-wrap gap-x-8 gap-y-2 text-sm">
      {facts.map((f) => (
        <div key={f.label} className="min-w-0">
          <dt className="text-[13px] text-report-muted">{f.label}</dt>
          <dd className="[overflow-wrap:anywhere]">{f.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * How many rules ran and how they came out, in the parts that are not "kept" first and in ink. The request rule is the one
 * the engine lists as not run, so when it did not run the line says so here instead of in a row of its own.
 */
function ScopeLine({ report }: { report: CallReport }) {
  const { checked, parts } = scopeOf(report.results);
  // The request rule is not run on any call, so the sentence only means something where a change was committed:
  // a rule about what was said or what was verified before a change had a booking, cancel or reschedule to look at.
  const committedChange = report.results.some((c) => (c.contract === "spoken_matches_committed" || c.contract === "verified_before_change") && c.result !== "not_applicable" && c.result !== "not_run");
  const requestNotChecked = committedChange && report.results.some((c) => c.contract === "committed_matches_request" && c.result === "not_run");
  return (
    <p data-scope className="mt-3 max-w-[62ch] text-[15px] leading-snug text-report-ink-2">
      {checked === 0 ? (
        report.verdict === "needs_review" ? SCOPE_NONE_REVIEW : SCOPE_NONE
      ) : (
        <>
          {scopeLead(checked)}{" "}
          {parts.map((p, i) => (
            <span key={p.word}>
              {p.held ? `${p.count} ${p.word}` : <strong className="font-semibold text-report-ink">{`${p.count} ${p.word}`}</strong>}
              {i < parts.length - 1 ? ", " : "."}
            </span>
          ))}
        </>
      )}
      {requestNotChecked ? ` ${SCOPE_REQUEST_NOT_CHECKED}` : null}
    </p>
  );
}

/**
 * `keep` (local mode only) adds "Keep as a test": one quiet action at the end of the verdict row, and, when it is clicked, a
 * panel under the scope line. Closed, it adds nothing between the verdict and the sentence that answers the page. The
 * KeepProvider sits above, in CallReportView, so a rule's "How this was checked" can open the same panel.
 * `provenance` (hosted samples only) says whether the call is real or an edit.
 */
export function ReportHeader({ report, keep = false, provenance, edit, checking }: { report: CallReport; keep?: boolean; provenance?: string; edit?: { changed: string; href: string }; checking?: { dueInSec?: number } }) {
  // Still being looked up on the schedule: the Checking banner in place of the verdict, its sentence and the scope line. Who the call was with stays.
  if (checking) {
    return (
      <header>
        <CheckingBanner key={checking.dueInSec ?? "later"} dueInSec={checking.dueInSec} />
        <PatientStrip report={report} />
      </header>
    );
  }
  const answer = answerOf(report);
  return (
    <header>
      <div className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1">
        <VerdictBadge verdict={report.verdict} />
        {provenance ? <span data-provenance className="text-sm text-report-muted">{provenance}</span> : null}
        {keep ? (
          <div className="sm:ml-auto">
            <KeepAction />
          </div>
        ) : null}
      </div>
      {edit ? (
        <div data-edit-note className="mt-1 max-w-[62ch] text-sm leading-snug text-report-muted">
          <p>
            {EDIT_CHANGED} {edit.changed}
          </p>
          <Link href={edit.href} className="inline-flex min-h-11 items-center rounded text-report-accent underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent">
            {EDIT_SOURCE_LINK}
          </Link>
        </div>
      ) : null}
      <h1 className="mt-3 max-w-[40ch] break-words font-display text-[26px] font-semibold leading-[1.2] tracking-[-0.01em] sm:text-[34px]">
        {answer ? <span data-answer>{plainCodes(answer.text)}</span> : report.verdict === "nothing_done" ? <QuietHeadline text={plainCodes(report.headline)} /> : <span data-headline>{plainCodes(report.headline)}</span>}
      </h1>
      <WhatToDo report={report} />
      <PatientStrip report={report} />
      <ScopeLine report={report} />
      {keep ? <KeepPanel /> : null}
    </header>
  );
}
