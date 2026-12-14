// The reports the "Patients to call back" page reads, by mode, as a ready view. Server only (it reads the visitor's cookie).
// A hosted copy: the built-in sample calls and this visitor's own demo calls. Local mode: the calls the pull holds.
import { demoCallReport, yourDemoCallIds } from "@/demo-call/report-source";
import { demoSamples, sampleEditNotes } from "@/demo-samples";
import { isLocalMode } from "@/pull/local";
import { pulledCallerIds, pulledChecking, pulledNotConnected, pulledReports } from "@/pull/pull";
import type { CallReport } from "@/report/schema";
import { phonesFor } from "./phone";
import { callbackView, type CallbackView } from "./view";

export async function loadCallbackView(nowMs: number = Date.now()): Promise<CallbackView> {
  if (isLocalMode()) {
    const own = pulledReports();
    return callbackView({ samples: [], own, nowMs, meta: phonesFor(own, pulledCallerIds()), checking: pulledChecking(), notConnected: pulledNotConnected() });
  }
  const own: CallReport[] = [];
  for (const id of await yourDemoCallIds()) {
    const report = await demoCallReport(id);
    if (report) own.push(report);
  }
  const samples = demoSamples().map((s) => s.report);
  return callbackView({ samples, own, nowMs, meta: phonesFor([...samples, ...own], {}, true), sampleEdits: sampleEditNotes() });
}
