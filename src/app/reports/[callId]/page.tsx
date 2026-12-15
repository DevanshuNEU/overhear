// The call detail screen. It reads one report through getReport, so the engine can replace the
// samples without this file changing. A report that does not validate is never rendered.
import { Suspense, use } from "react";
import { notFound } from "next/navigation";
import { answerOf } from "@/components/report/answer";
import { CallReportView } from "@/components/report/CallReportView";
import { LoadingView } from "@/components/report/LoadingView";
import { UnreadableView } from "@/components/report/UnreadableView";
import { getFileReport } from "@/files/store";
import { reportAfterChecking } from "@/local-schedule/status";
import { kickScheduleTickForPage } from "@/local-schedule/kick-page";
import { isLocalMode } from "@/pull/local";
import { PAGE_NAME, PRIVATE_PREVIEW, PROVENANCE, REPORT_TITLE, reportTabTitle, samplePreviewDescription } from "@/report/labels";
import { previewTitle } from "../previewTitle";
import { echoableId } from "@/components/report/format";
import type { CallReport } from "@/report/schema";
import { SAMPLE_REPORTS } from "@/report/samples";
import { sampleEdit, sampleKind, sampleReport } from "@/demo-samples";
import { getReport, readyDelay } from "@/report/store";
import { ReportChecking } from "@/components/report/ReportChecking";

type Props = { params: Promise<{ callId: string }> };

// The page leads with a specific sentence (its headline), so that sentence goes in the tab's title. The call ID comes from
// the address, so it is repeated only when it looks like an ID, the same check the not-found page makes.
export async function generateMetadata({ params }: Props) {
  const { callId } = await params;
  const found = await getReport(callId);
  const id = echoableId(callId) ?? REPORT_TITLE;
  // A found hosted report is titled by its headline, never its id. Local mode has no call text in the title.
  const title = found.status !== "found" ? `${id} - ${PAGE_NAME}` : reportTabTitle(isLocalMode() ? null : previewTitle(answerOf(found.report)?.text ?? found.report.headline));
  // A link preview never comes from a local copy, where a report is a real call.
  if (isLocalMode() || found.status !== "found") return { title };
  // A sample's preview is its own headline and verdict. Any other report is a visitor's own call, so its preview carries
  // nothing from the call: no headline, which can quote the caller, and no patient detail.
  const isSample = SAMPLE_REPORTS.some((r) => r.callId === found.report.callId) || sampleReport(found.report.callId) !== undefined;
  const preview = isSample ? previewTitle(answerOf(found.report)?.text ?? found.report.headline) : PRIVATE_PREVIEW.title;
  const description = isSample ? samplePreviewDescription(found.report.verdict, found.report.headline) : PRIVATE_PREVIEW.description;
  return { title, openGraph: { type: "website", siteName: PAGE_NAME, title: preview, description, images: ["/opengraph-image"] }, twitter: { card: "summary_large_image", title: preview, description, images: ["/opengraph-image"] }, description };
}

/** Holds the report back until it is ready. With no wait it shows at once, so a normal load never suspends. */
function Ready({ report, wait, keep, provenance, edit, checking }: { report: CallReport; wait: Promise<void> | null; keep: boolean; provenance?: string; edit?: { changed: string; href: string }; checking?: { dueInSec?: number } }) {
  if (wait) use(wait);
  return <CallReportView report={report} keep={keep} provenance={provenance} edit={edit} checking={checking} />;
}

// The lookup comes first and is not inside any loading boundary, so a missing call answers a real 404.
// Only after it has found the report does the page show its loading screen, in place.
export default async function ReportPage({ params }: Props) {
  const { callId } = await params;
  await kickScheduleTickForPage();
  const found = await getReport(callId);
  if (found.status === "not_found") notFound();
  if (found.status === "unreadable") return <UnreadableView callId={found.callId} problems={found.problems} />;
  // "Keep as a test" is for a real Retell call on this computer: never the hosted demo, never one of the built-in
  // samples, and never a call read from a file (keeping one reads the call from Retell again).
  // A visitor's own demo call that still waits on a read of the clinic's schedule has no verdict yet: it says so, and the page fills in when the read lands.
  let report = found.report;
  let checking: { dueInSec?: number } | undefined;
  const isSample = SAMPLE_REPORTS.some((r) => r.callId === found.report.callId) || sampleReport(found.report.callId) !== undefined;
  if (!isLocalMode() && !isSample) {
    const { demoCallWaitingFor } = await import("@/demo-call/report-source");
    const waiting = await demoCallWaitingFor(callId);
    if (waiting) return <ReportChecking callId={callId} dueInSec={waiting.dueInSec} booking={waiting.booking} />;
  }
  // A local call whose booking is still being checked on the clinic's schedule has no verdict yet: the same calm state, and the page renders again every few seconds.
  if (isLocalMode() && !isSample) {
    const after = await reportAfterChecking(callId, getReport);
    // Still being checked: the whole report, with a Checking banner in place of the verdict (CallReportView leaves the verdict and the schedule rule pending).
    if (after.checking) checking = after.checking;
    // The report as it stands now: a tick may have finished since the first read above.
    else if (after.fresh.status === "found") report = after.fresh.report;
  }
  const keep = isLocalMode() && !SAMPLE_REPORTS.some((r) => r.callId === found.report.callId) && sampleReport(found.report.callId) === undefined && getFileReport(callId) === undefined;
  // On a hosted copy the verdict says where the call came from: the built-in samples are real calls or edits of them.
  const kind = isLocalMode() ? undefined : sampleKind(found.report.callId);
  const edited = kind === "edit" ? sampleEdit(found.report.callId) : undefined;
  const edit = edited ? { changed: edited.changed, href: `/reports/${edited.sourceCallId}` } : undefined;
  return (
    <Suspense fallback={<LoadingView />}>
      <Ready report={report} wait={readyDelay(found.report.callId)} keep={keep && !checking} provenance={kind ? PROVENANCE[kind] : undefined} edit={edit} checking={checking} />
    </Suspense>
  );
}
