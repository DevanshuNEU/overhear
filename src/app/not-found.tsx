// The page for an address that is not a page: the same nav as the rest of the product, one sentence and the way back.
import Link from "next/link";
import { isLocalMode } from "@/pull/local";
import { PAGE_NAME } from "@/report/labels";
import { navView } from "./navView";
import { ProductNav } from "./ProductNav";
import { SAMPLE_WORDS } from "./sampleListWords";

export const metadata = { title: `Page not found - ${PAGE_NAME}` };

export default async function NotFound() {
  const local = isLocalMode();
  return (
    <div className="report min-h-screen bg-report-canvas font-sans text-report-ink">
      <div className="mx-auto max-w-[1224px] px-4 pb-24 pt-6 sm:px-6">
        {local ? <ProductNav view={await navView()} /> : <ProductNav hosted />}
        <main className="pt-10 sm:pt-20">
          <h1 className="font-display text-[34px] font-semibold leading-[1.1] tracking-[-0.02em] sm:text-[46px]">{SAMPLE_WORDS.notFound}</h1>
          <Link
            href="/"
            className="mt-6 inline-flex min-h-12 items-center justify-center rounded-md bg-report-accent px-5 text-[15px] font-semibold text-white hover:bg-report-accent/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent"
          >
            {local ? SAMPLE_WORDS.notFoundLocalLink : SAMPLE_WORDS.notFoundLink}
          </Link>
        </main>
      </div>
    </div>
  );
}
