// "It checks bookings too.": three short cards, each one a sample call and the one thing it shows. The whole card is a
// link to that call's report. Everything on a card but its title is read from the sample (see exampleCardData.ts).
import { Badge, VERDICT_TONE } from "@/components/report/StatusBadge";
import { markQuotesReadable } from "@/components/report/highlight";
import { experienceLineFor, VERDICT_LABEL } from "@/report/labels";
import { CardPart } from "./BrokenPromiseCard";
import type { ExampleCard } from "./exampleCardData";
import { SAMPLE_WORDS } from "./sampleListWords";

export function ExampleCards({ cards }: { cards: ExampleCard[] }) {
  if (cards.length === 0) return null;
  return (
    <section aria-labelledby="examples-heading" className="mt-16 sm:mt-20">
      <h2 id="examples-heading" className="font-display text-2xl font-semibold leading-tight tracking-[-0.01em]">
        {SAMPLE_WORDS.examplesHeading}
      </h2>
      <p className="mt-3 max-w-[62ch] text-report-muted">{SAMPLE_WORDS.examplesSub}</p>
      <ul aria-label={SAMPLE_WORDS.examplesLabel} className="mt-6 grid gap-4 md:grid-cols-3">
        {cards.map((c) => (
          <li key={c.callId} className="flex">
            <a
              href={`/reports/${encodeURIComponent(c.callId)}`}
              className="flex w-full flex-col rounded-md border border-report-line-strong bg-report-surface p-5 hover:border-report-ink-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent"
            >
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <Badge tone={VERDICT_TONE[c.verdict]} label={VERDICT_LABEL[c.verdict]} />
                <span className="text-[13px] text-report-muted">{c.tag}</span>
              </div>
              <span className="mt-4 text-lg font-semibold leading-snug">{c.title}</span>
              <div className="mt-4 grid gap-4">
                <CardPart label={SAMPLE_WORDS.said} time={c.claim.time}>
                  {markQuotesReadable(c.claim.quote, [c.claim.quote], c.claim.result === "violated" ? "bg-report-critical-mark" : "bg-report-calm-mark")}
                </CardPart>
                <CardPart label={SAMPLE_WORDS.did}>{c.claim.did}</CardPart>
              </div>
              {c.experienceProblems > 0 ? <span className="mt-auto pt-5 text-[13px] text-report-muted">{experienceLineFor(c.experienceProblems, c.verdict, c.notes)}</span> : null}
              <span className={`${c.experienceProblems > 0 ? "mt-1.5" : "mt-auto pt-5"} text-sm font-medium text-report-accent`}>{SAMPLE_WORDS.openReport}</span>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
