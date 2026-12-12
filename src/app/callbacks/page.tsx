// /callbacks: the list of patients to call back, read-only. On a hosted copy it is the built-in sample calls plus this
// visitor's own demo calls (cookie-gated, as on the report page). In local mode it is whatever calls the pull holds
// (src/callbacks/load.ts). Rendered per request: the clock and the cookie decide what shows.
import type { Metadata } from "next";
import { loadCallbackView } from "@/callbacks/load";
import { isLocalMode } from "@/pull/local";
import { PAGE_WORDS } from "@/callbacks/view";
import { CallbackScreen } from "./CallbackScreen";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: `${PAGE_WORDS.title} - Overhear`, robots: { index: false } };

export default async function CallbacksPage() {
  // The local copy gets the local nav, the same as its other pages.
  return <CallbackScreen view={await loadCallbackView()} hosted={!isLocalMode()} />;
}
