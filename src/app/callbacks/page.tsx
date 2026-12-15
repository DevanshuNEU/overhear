// /callbacks: the list of patients to call back. On a hosted copy it is the built-in sample calls plus this visitor's own demo
// calls (cookie-gated, as on the report page). In local mode it is whatever calls the pull holds (src/callbacks/load.ts).
// The front desk can claim a row and note what happened (CallbackDesk): kept in the browser on a hosted copy, in a local
// file in local mode, and never on the hosted server. Rendered per request: the clock and the cookie decide what shows.
import type { Metadata } from "next";
import { loadCallbackView } from "@/callbacks/load";
import { kickScheduleTickForPage } from "@/local-schedule/kick-page";
import { isLocalMode } from "@/pull/local";
import { navView } from "@/app/navView";
import { openDentalConnected } from "@/schedule/opendental/connected";
import { PAGE_WORDS } from "@/callbacks/view";
import { CallbackDesk } from "./CallbackDesk";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: `${PAGE_WORDS.title} - Overhear`, robots: { index: false } };

export default async function CallbacksPage() {
  // The local copy gets the local nav with the same view its other pages resolve (Retell, files or both).
  const local = isLocalMode();
  await kickScheduleTickForPage();
  return <CallbackDesk view={await loadCallbackView()} mode={local ? "local" : "session"} hosted={!local} navView={local ? await navView() : undefined} openDental={local ? await openDentalConnected() : undefined} />;
}
