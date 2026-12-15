// /settings/open-dental: the Open Dental keys, reachable at any time in local mode (the first connect screen has the
// same section). A hosted copy answers 404 (the proxy says so too). Rendered per request.
import Link from "next/link";
import { notFound } from "next/navigation";
import { isLocalMode } from "@/pull/local";
import { ForgetEverythingSection } from "../../ForgetEverythingSection";
import { OpenDentalSection } from "../../OpenDentalSection";
import { ProductNav } from "../../ProductNav";
import { navView } from "../../navView";

export const dynamic = "force-dynamic";

export const metadata = { title: "Open Dental - Overhear", robots: { index: false } };

export default async function OpenDentalSettingsPage() {
  if (!isLocalMode()) notFound();
  return (
    <div className="report min-h-screen bg-report-canvas font-sans text-report-ink">
      <div className="mx-auto max-w-[1200px] px-4 pb-24 pt-6 sm:px-6">
        <ProductNav view={await navView()} />
        <main className="max-w-[640px]">
          <OpenDentalSection />
          <ForgetEverythingSection />
          <p className="mt-10 text-sm">
            <Link href="/" className="font-medium underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent">
              Back to your calls
            </Link>
          </p>
        </main>
      </div>
    </div>
  );
}
