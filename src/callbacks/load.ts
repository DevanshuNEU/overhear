// The reports the "Patients to call back" page reads, by mode, as a ready view. Server only (it reads the visitor's cookie).
// A hosted copy: the built-in sample calls and this visitor's own demo calls. Local mode: the calls the pull holds.
import { demoCallReport, yourDemoCallIds } from "@/demo-call/report-source";
import { demoSamples } from "@/demo-samples";
import { isLocalMode } from "@/pull/local";
import { pulledReports } from "@/pull/pull";
import type { CallReport } from "@/report/schema";
import { callbackView, type CallbackView } from "./view";

export async function loadCallbackView(nowMs: number = Date.now()): Promise<CallbackView> {
  if (isLocalMode()) return callbackView({ samples: [], own: pulledReports(), nowMs });
  const own: CallReport[] = [];
  for (const id of await yourDemoCallIds()) {
    const report = await demoCallReport(id);
    if (report) own.push(report);
  }
  return callbackView({ samples: demoSamples().map((s) => s.report), own, nowMs });
}
