"use client";

// What `/` shows on a hosted copy: the sample calls, each already checked by the engine on the server. It reuses the
// call list's rows, filters and counts, and has none of its pull: no polling, no choice of how many calls, no
// Check again, no Disconnect. Which calls show is in the address (?show=failed), as on the local list.
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import type { PullRow } from "@/pull/pull";
import type { CallReport } from "@/report/schema";
import { VERDICT_LABEL } from "@/report/labels";
import type { Verdict } from "@/report/schema";
import { BrokenPromiseCard } from "./BrokenPromiseCard";
import { BUTTON, PRIMARY } from "./callClient";
import { CallRow } from "./CallRow";
import { HowItDecides } from "./HowItDecides";
import { ExampleCards } from "./ExampleCards";
import type { ExampleCard } from "./exampleCardData";
import { RunSection } from "./RunSection";
import { FilterLink, hrefFor } from "./CallListScreen";
import { countRows, filterRows, parseFilter, splitRows, type Filter } from "./callListModel";
import { LIST_WORDS } from "./callListWords";
import { DEMO_CALL_WORDS } from "./demoCallWords";
import { DemoCallBand } from "./DemoCallBand";
import { ProductNav } from "./ProductNav";
import { SAMPLE_WORDS } from "./sampleListWords";

type Props = {
  /** The sample calls, as the server checked them. */
  rows: PullRow[];
  /** The server saw a valid owner cookie and ?owner=1: say so, above the call band. */
  ownerSignedIn?: boolean;
  /** How many of the samples are real calls and how many are edits, counted from the cases. */
  sources?: { real: number; edited: number };
  /** The report whose first broken promise shows as a card under the headline. */
  featured?: CallReport;
  /** Whether each sample is a real call or an edit of one, by call id. */
  kinds?: Record<string, "real" | "edit">;
  /** The three example cards under the hero, worked out on the server from the sample reports. */
  examples?: ExampleCard[];
  /** The report at the top is the September 23 transfer call, so the call sheet can point at it. */
  heroTransfer?: boolean;
};

const noop = () => {};

/** The first stop for a keyboard: jumps past the nav to the main part of the page. */
function SkipLink() {
  return (
    <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-10 focus:rounded-md focus:bg-report-surface focus:px-3 focus:py-2 focus:text-sm focus:outline-2 focus:outline-report-accent">
      {SAMPLE_WORDS.skipToMain}
    </a>
  );
}

export function SampleListScreen({ rows, ownerSignedIn = false, sources, featured, kinds, examples = [], heroTransfer = false }: Props) {
  const router = useRouter();
  const filter = parseFilter(useSearchParams()?.get("show"));
  const counts = countRows(rows);
  const { attention, rest } = splitRows(rows);
  const matches = filter === "all" ? rows : filterRows(rows, filter);
  const select = (next: Filter) => router.replace(hrefFor(next), { scroll: false });
  const from: Verdict | undefined = filter === "all" ? undefined : filter;

  const renderRows = (list: PullRow[]) =>
    list.map((row) => <CallRow key={row.callId} row={row} timeZone="UTC" settled retrying={false} retryFailed={false} onRetry={noop} from={from} showTime={false} tag={kinds?.[row.callId] ? SAMPLE_WORDS.kind[kinds[row.callId]] : undefined} />);

  return (
    <div className="report min-h-screen bg-report-canvas font-sans text-report-ink">
      <SkipLink />
      <div className="mx-auto max-w-[1224px] px-4 pb-16 pt-6 sm:px-6">
        <ProductNav current="calls" hosted home />
        <main id="main" tabIndex={-1} className="outline-none">
          <div className="grid gap-x-14 gap-y-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] lg:items-center">
            <div>
              <h1 className="max-w-[16ch] font-display text-[34px] font-semibold leading-[1.1] tracking-[-0.02em] sm:max-w-[18ch] lg:text-[46px]">{SAMPLE_WORDS.headline}</h1>
              <p className="mt-4 max-w-[52ch] text-[18px] leading-relaxed text-report-ink-2 sm:text-[19px]">{SAMPLE_WORDS.sub}</p>
              {ownerSignedIn ? <p className="mt-4 text-sm text-report-muted">{DEMO_CALL_WORDS.ownerSignedIn}</p> : null}
              <div className="mt-7 flex flex-col gap-3 sm:flex-row">
                {featured ? (
                  <Link href={`/reports/${featured.callId}`} className={`${PRIMARY} min-h-12 px-5 text-[15px]`}>
                    {SAMPLE_WORDS.seeReport}
                  </Link>
                ) : null}
                <a href="#call" className={`${BUTTON} min-h-12 px-5 text-[15px]`}>
                  {SAMPLE_WORDS.callDemo}
                </a>
              </div>
              <p className="mt-5 max-w-[52ch] text-[15px] text-report-ink-2">{SAMPLE_WORDS.madeUp}</p>
              <p className="mt-2 max-w-[52ch] text-sm text-report-muted">{SAMPLE_WORDS.heroNote}</p>
            </div>
            {featured ? <BrokenPromiseCard report={featured} edited={kinds?.[featured.callId] === "edit"} /> : null}
          </div>

          <HowItDecides />

          <ExampleCards cards={examples} />

          <DemoCallBand heroTransfer={heroTransfer} />

          <h2 id="samples" className="mt-16 scroll-mt-6 font-display text-2xl font-semibold leading-tight tracking-[-0.01em] sm:mt-20">
            {SAMPLE_WORDS.dashboardHeading(counts.total)}
          </h2>
          {sources ? <p className="mt-3 max-w-[62ch] text-report-muted">{SAMPLE_WORDS.dashboardSub(sources.real, sources.edited)}</p> : null}
          <p className="mt-2">
            <Link href="/callbacks" className="inline-flex min-h-11 items-center rounded-md text-sm text-report-ink-2 underline underline-offset-2 hover:text-report-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent">
              {SAMPLE_WORDS.callbackListLink}
            </Link>
          </p>

          <nav aria-label={LIST_WORDS.summaryLabel} className="mt-4 flex flex-wrap gap-x-5 whitespace-nowrap text-sm sm:gap-x-6">
            <FilterLink label={LIST_WORDS.all} n={counts.total} filter="all" active={filter === "all"} onSelect={select} />
            <FilterLink label={VERDICT_LABEL.failed} n={counts.failed} tone="critical" filter="failed" active={filter === "failed"} onSelect={select} />
            <FilterLink label={VERDICT_LABEL.needs_review} n={counts.needsReview} tone="warning" filter="needs_review" active={filter === "needs_review"} onSelect={select} />
            {/* On a phone the row breaks after the third filter, so it reads three and two. */}
            <span aria-hidden className="basis-full sm:hidden" />
            <FilterLink label={VERDICT_LABEL.passed} n={counts.passed} filter="passed" active={filter === "passed"} onSelect={select} />
            <FilterLink label={VERDICT_LABEL.nothing_done} n={counts.nothingDone} filter="nothing_done" active={filter === "nothing_done"} onSelect={select} />
          </nav>

          {filter === "all" ? (
            <div className="-mx-3 mt-6">
              {attention.length > 0 ? (
                <>
                  <h2 className="mb-1 px-3 text-sm font-semibold">{LIST_WORDS.attentionHeading}</h2>
                  <ul aria-label={LIST_WORDS.attentionHeading} className="border-y border-report-line bg-report-surface">
                    {renderRows(attention)}
                  </ul>
                </>
              ) : null}
              {rest.length > 0 ? (
                <>
                  {attention.length > 0 ? <h2 className="mb-1 mt-8 px-3 text-sm font-semibold">{LIST_WORDS.restHeading}</h2> : null}
                  <ul aria-label={attention.length > 0 ? LIST_WORDS.restHeading : SAMPLE_WORDS.listLabel} className="border-y border-report-line bg-report-surface">
                    {renderRows(rest)}
                  </ul>
                </>
              ) : null}
            </div>
          ) : matches.length > 0 ? (
            <div className="-mx-3 mt-6">
              <ul aria-label={VERDICT_LABEL[filter]} className="border-y border-report-line bg-report-surface">
                {renderRows(matches)}
              </ul>
            </div>
          ) : (
            <div className="mt-10 max-w-[760px]">
              <h2 className="text-lg font-semibold">{SAMPLE_WORDS.noMatches[filter]}</h2>
              <Link
                href="/"
                onClick={(e) => {
                  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                  e.preventDefault();
                  select("all");
                }}
                className="mt-2 inline-flex min-h-11 items-center rounded-md text-sm font-medium text-report-accent underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent"
              >
                {SAMPLE_WORDS.showAll}
              </Link>
            </div>
          )}

          {matches.some((r) => r.notes?.includes("request_not_checked")) ? <p className="mt-4 text-[13px] text-report-muted">{LIST_WORDS.requestNotChecked}</p> : null}

          <RunSection />
        </main>
      </div>
    </div>
  );
}
