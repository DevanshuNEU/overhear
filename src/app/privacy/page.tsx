// /privacy: what Overhear does with data, in plain words (privacyWords.ts). Public on a hosted copy (src/lib/auth-gate.ts).
import type { Metadata } from "next";
import { isLocalMode } from "@/pull/local";
import { ProductNav } from "../ProductNav";
import { CONTACT_URL, SAMPLE_WORDS } from "../sampleListWords";
import { PRIVACY_WORDS as WORDS } from "./privacyWords";

export const metadata: Metadata = { title: WORDS.title };

// Local mode is read from the environment, so no build may bake in the nav.
export const dynamic = "force-dynamic";

export default function PrivacyPage() {
  return (
    <div className="report min-h-screen bg-report-canvas font-sans text-report-ink">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-10 focus:rounded-md focus:bg-report-surface focus:px-3 focus:py-2 focus:text-sm focus:outline-2 focus:outline-report-accent"
      >
        {SAMPLE_WORDS.skipToMain}
      </a>
      <div className="mx-auto max-w-[1224px] px-4 pb-16 pt-6 sm:px-6">
        {isLocalMode() ? <ProductNav /> : <ProductNav hosted />}
        <main id="main" tabIndex={-1} className="max-w-[68ch] outline-none">
          <h1 className="font-display text-[34px] font-semibold leading-[1.1] tracking-[-0.02em] sm:text-[46px]">{WORDS.headline}</h1>
          <p className="mt-4 text-[18px] leading-relaxed text-report-ink-2">{WORDS.intro}</p>
          {WORDS.sections.map((section) => (
            <section key={section.heading} className="mt-10 sm:mt-12">
              <h2 className="font-display text-2xl font-semibold leading-tight tracking-[-0.01em]">{section.heading}</h2>
              <ul className="mt-4 grid gap-3 text-[17px] leading-relaxed">
                {section.items.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </section>
          ))}
          <p className="mt-10 text-[17px]">
            {WORDS.contactBefore}
            <a href={CONTACT_URL} className="text-report-accent underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent">
              {WORDS.contactLink}
            </a>
            {WORDS.contactAfter}
          </p>
        </main>
      </div>
    </div>
  );
}
