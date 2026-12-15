// `/` belongs to the product. A hosted copy has no Retell key, so it shows the sample calls: real calls from the demo
// agent, checked by the engine on the server. In local mode (`OVERHEAR_LOCAL=1`) it is the connect screen: paste a
// Retell key, or, when one is saved, the list of the latest calls and what the engine found in each. Rendered per
// request (see `dynamic`), so `next build` cannot bake in either branch.
import { cookies } from "next/headers";
import { OWNER_COOKIE, verifyOwnerCookie } from "@/demo-call/owner";
import { env } from "@/lib/env";
import { leadSample, sampleKinds, sampleRows, sampleSourceCounts } from "@/demo-samples";
import { hasFiles } from "@/files/store";
import { displayConfigPath, hasKey, KeyStoreError } from "@/pull/key-store";
import { kickScheduleTickForPage } from "@/local-schedule/kick-page";
import { isLocalMode } from "@/pull/local";
import type { ConnectError } from "@/pull/labels";
import { logSafe, safeError } from "@/pull/redact";
import { openDentalConnected } from "@/schedule/opendental/connected";
import { isSeptemberTransfer } from "./claimCard";
import { exampleCards } from "./exampleCardData";
import { HomeScreen } from "./HomeScreen";
import { SampleListScreen } from "./SampleListScreen";

export const dynamic = "force-dynamic";

/** Whether a key is saved, or the reason the key store would not open. */
async function savedKey(): Promise<{ stored: boolean; storeError?: ConnectError }> {
  try {
    return { stored: await hasKey() };
  } catch (err) {
    // The store refused to open: say why on screen, in its own words. Anything else is logged without detail.
    if (err instanceof KeyStoreError) return { stored: false, storeError: err.code };
    const safe = safeError(err);
    logSafe("connect.read_failed", safe.status === undefined ? { name: safe.name, code: safe.code } : { name: safe.name, status: safe.status, code: safe.code });
    return { stored: false, storeError: "store_failed" };
  }
}

type Props = { searchParams?: Promise<Record<string, string | string[] | undefined>> };

/** True only when the address says ?owner=1 and the request carries an owner cookie this server signed. The query alone proves nothing. */
async function ownerSignedIn(searchParams: Props["searchParams"]): Promise<boolean> {
  if ((await searchParams)?.owner !== "1") return false;
  return verifyOwnerCookie((await cookies()).get(OWNER_COOKIE)?.value, env.RETELL_API_KEY);
}

export default async function Home({ searchParams }: Props = {}) {
  if (!isLocalMode()) return <SampleListScreen rows={sampleRows()} sources={sampleSourceCounts()} featured={leadSample().report} heroTransfer={isSeptemberTransfer(leadSample().report, leadSample().row.startedAt)} kinds={sampleKinds()} examples={exampleCards()} ownerSignedIn={await ownerSignedIn(searchParams)} />;

  await kickScheduleTickForPage();
  const { stored, storeError } = await savedKey();
  return <HomeScreen stored={stored} location={displayConfigPath()} storeError={storeError} filesOpen={hasFiles()} openDental={await openDentalConnected()} />;
}
