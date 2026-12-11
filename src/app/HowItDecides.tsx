// "How it decides": the three steps from the call record to a verdict, in a row on a wide screen and stacked on a phone.
// Plain numbered text, no cards. Words are in sampleListWords.ts.
import { POLICY_URL, SAMPLE_WORDS as WORDS } from "./sampleListWords";

export function HowItDecides() {
  return (
    <section id="how-it-works" aria-labelledby="decides-heading" className="mt-16 scroll-mt-6 sm:mt-20">
      <h2 id="decides-heading" className="font-display text-2xl font-semibold leading-tight tracking-[-0.01em]">
        {WORDS.decidesHeading}
      </h2>
      <ol aria-label={WORDS.decidesLabel} className="mt-6 grid gap-5 lg:grid-cols-3 lg:gap-8">
        {WORDS.decidesSteps.map((step, i) => (
          <li key={step.bold} className="grid grid-cols-[1.75rem_1fr] items-baseline gap-3">
            <span aria-hidden className="inline-grid size-6 place-items-center rounded-full border border-report-line-strong text-xs text-report-ink-2">
              {i + 1}
            </span>
            <span>
              <b className="font-semibold">{step.bold}</b>
              {step.rest}
            </span>
          </li>
        ))}
      </ol>
      <p className="mt-5 text-sm text-report-muted">
        {WORDS.decidesToolsBefore}
        <a href={POLICY_URL} className="inline-flex min-h-11 items-center rounded-md text-report-accent underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent">
          {WORDS.decidesPolicyLink}
        </a>
        {WORDS.decidesToolsAfter}
      </p>
    </section>
  );
}
