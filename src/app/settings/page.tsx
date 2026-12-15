// /settings: the local settings page, reachable from the nav at any time in local mode. Retell, Open Dental, and removing
// everything Overhear saved. A hosted copy answers 404 (the proxy says so too). Rendered per request.
import { notFound } from "next/navigation";
import { displayConfigPath, hasKey } from "@/pull/key-store";
import { isLocalMode } from "@/pull/local";
import { SettingsSections } from "../SettingsSections";
import { ProductNav } from "../ProductNav";
import { navView } from "../navView";

export const dynamic = "force-dynamic";

export const metadata = { title: "Settings - Overhear", robots: { index: false } };

/** Whether a key is saved. A store that will not open counts as not connected: the home page says why. */
async function retellConnected(): Promise<boolean> {
  try {
    return await hasKey();
  } catch {
    return false;
  }
}

export default async function SettingsPage() {
  if (!isLocalMode()) notFound();
  return (
    <div className="report min-h-screen bg-report-canvas font-sans text-report-ink">
      <div className="mx-auto max-w-[1200px] px-4 pb-24 pt-6 sm:px-6">
        <ProductNav current="settings" view={await navView()} right={null} />
        <main className="max-w-[640px]">
          <h1 className="font-display text-[26px] font-semibold leading-[1.2] tracking-[-0.01em] sm:text-[32px] sm:tracking-[-0.02em]">Settings</h1>
          <SettingsSections retellConnected={await retellConnected()} location={displayConfigPath()} />
        </main>
      </div>
    </div>
  );
}
