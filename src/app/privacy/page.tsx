// /privacy, the clinic's trust page: where patient information goes, in plain words (privacyWords.ts). Public on a hosted copy (src/lib/auth-gate.ts).
import type { Metadata } from "next";
import { isLocalMode } from "@/pull/local";
import { navView } from "../navView";
import { ProductNav } from "../ProductNav";
import { CONTACT_URL, SAMPLE_WORDS } from "../sampleListWords";
import { HOSTED_ORDER, LOCAL_ORDER, PRIVACY_WORDS as WORDS, type PlainSection } from "./privacyWords";

export const metadata: Metadata = { title: WORDS.title };

// Local mode is read from the environment, so no build may bake in the nav.
export const dynamic = "force-dynamic";

const FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent";

/** One quiet line at the end of a section: the files in the repo that make it true. */
function Checked({ paths }: { paths: readonly string[] }) {
  return (
    <div className="mt-5 flex flex-wrap items-center gap-x-4 text-[14px] text-report-muted">
      <span>{WORDS.checkedLabel}</span>
      <ul className="contents">
        {paths.map((path) => (
          <li key={path}>
            <a href={WORDS.repoBlobBase + path} className={`inline-flex min-h-6 items-center underline underline-offset-2 hover:text-report-ink ${FOCUS}`}>
              <code>{path}</code>
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Section({ section, saved }: { section: PlainSection; saved: boolean }) {
  return (
    <section id={section.id} aria-labelledby={`${section.id}-heading`} className="mt-10 scroll-mt-6 sm:mt-12">
      <h2 id={`${section.id}-heading`} className="font-display text-2xl font-semibold leading-tight tracking-[-0.01em]">
        {section.heading}
      </h2>
      <p className="mt-3 text-[17px] leading-relaxed">{section.answer}</p>
      {section.points ? (
        <ul className="mt-4 grid list-disc gap-3 pl-5 text-[17px] leading-relaxed marker:text-report-muted">
          {section.points.map((point) => (
            <li key={point}>{point}</li>
          ))}
        </ul>
      ) : null}
      {saved ? <SavedFiles /> : null}
      {section.after?.map((sentence) => (
        <p key={sentence} className="mt-4 text-[17px] leading-relaxed">
          {sentence}
        </p>
      ))}
      <Checked paths={section.checked} />
    </section>
  );
}

function SavedFiles() {
  return (
    <div className="mt-5">
      <h3 className="text-[17px] font-semibold">{WORDS.savedFilesLabel}</h3>
      <ul className="mt-3 grid gap-4">
        {WORDS.savedFiles.map((file) => (
          <li key={file.name} className="border-l-2 border-report-line pl-4 text-[17px] leading-relaxed">
            <code className="text-[15px] font-medium">{file.name}</code>
            <p>{file.holds}</p>
            <p className="text-report-ink-2">{file.remove}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}

export default async function PrivacyPage() {
  const local = isLocalMode();
  const order = local ? LOCAL_ORDER : HOSTED_ORDER;
  return (
    <div className="report min-h-screen bg-report-canvas font-sans text-report-ink">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-10 focus:rounded-md focus:bg-report-surface focus:px-3 focus:py-2 focus:text-sm focus:outline-2 focus:outline-report-accent"
      >
        {SAMPLE_WORDS.skipToMain}
      </a>
      <div className="mx-auto max-w-[1224px] px-4 pb-16 pt-6 sm:px-6">
        {local ? <ProductNav view={await navView()} /> : <ProductNav hosted />}
        <main id="main" tabIndex={-1} className="max-w-[68ch] outline-none">
          <h1 className="font-display text-[34px] font-semibold leading-[1.1] tracking-[-0.02em] sm:text-[46px]">{WORDS.headline}</h1>
          <p className="mt-4 text-[18px] leading-relaxed text-report-ink-2">{WORDS.lead}</p>
          {order.map((key) => (
            <Section key={key} section={WORDS.sections[key]} saved={key === "saved"} />
          ))}
          <p className="mt-10 text-[17px]">
            {WORDS.contactBefore}
            <a href={CONTACT_URL} className={`inline-flex min-h-6 items-center text-report-accent underline underline-offset-2 ${FOCUS}`}>
              {WORDS.contactLink}
            </a>
            {WORDS.contactAfter}
          </p>
        </main>
      </div>
    </div>
  );
}
