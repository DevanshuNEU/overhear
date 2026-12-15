"use client";

// One call in the list: when it started, how long it ran, the verdict and the one line the report gives. A call
// with a report links to it. A call without one says why in place and does not link. A call still waiting for its
// turn shows skeleton bars where the verdict and the line will land, with the real time and length already there.
import { useId } from "react";
import { ChevronRight, Loader2 } from "lucide-react";
import type { PullRow } from "@/pull/pull";
import type { Verdict } from "@/report/schema";
import { plainCodes, callLinkName, experienceLineFor, formatDuration, PLATFORM_LABEL, VERDICT_LABEL } from "@/report/labels";
import { Badge, ResultBadge, VerdictBadge } from "@/components/report/StatusBadge";
import { formatCallTime } from "./callListModel";
import { LIST_WORDS } from "./callListWords";

type Props = {
  row: PullRow;
  /** Zone for the call time. Unset means the browser's own. */
  timeZone?: string;
  /** The pull is over (done, stopped or failed), so a call that was never reached will not be. */
  settled: boolean;
  retrying: boolean;
  /** A retry of this call has come back and it is still an error. */
  retryFailed: boolean;
  /** Shown as a Retry button on a call that couldn't be loaded. Leave it out where retrying makes no sense. */
  onRetry?: (callId: string) => void;
  /** The filter the list is showing, carried to the report so it can step through the same calls. Unset for All. */
  from?: Verdict;
  /** Show when the call started. False on the sample list, whose calls share start times. */
  showTime?: boolean;
  /** Name the platform under the length. Set by a list whose calls come from more than one. */
  showPlatform?: boolean;
  /** A call read from a file: its report opens with `src=files`, so the report steps along the files list. */
  source?: "files";
  /** A short word after the length, such as whether a sample is a real call or an edit of one. */
  tag?: string;
};

// On a phone: time, length and verdict on one line, the sentence under them. From sm up: one aligned line.
const GRID =
  "grid min-h-12 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 px-3 py-3 sm:grid-cols-[9rem_6.5rem_9.5rem_minmax(0,1fr)_auto] sm:gap-y-0";
// Without the time (the sample list): length and verdict, then the sentence.
const GRID_NO_TIME =
  "grid min-h-12 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 px-3 py-3 sm:grid-cols-[6.5rem_9.5rem_minmax(0,1fr)_auto] sm:gap-y-0";

function Skeleton({ className }: { className: string }) {
  return <span aria-hidden className={`block h-4 rounded bg-report-calm-mark ${className}`} />;
}

function Verdict({ row, settled }: { row: PullRow; settled: boolean }) {
  // The booking is still being checked on the clinic's schedule: the same calm "Checking" as the hosted demo, no verdict colour.
  if (row.state === "report" && row.checking) {
    return (
      <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-report-line-strong px-2.5 py-0.5 text-[13px] font-medium text-report-ink-2">
        <Loader2 aria-hidden className="size-3.5 motion-safe:animate-spin" strokeWidth={2.5} />
        {LIST_WORDS.checking}
      </span>
    );
  }
  if (row.state === "report" && row.verdict) return <VerdictBadge verdict={row.verdict} />;
  if (row.state === "no_content") return <ResultBadge result="not_run" />;
  if (row.state === "error") return <Badge tone="warning" label={LIST_WORDS.couldntLoad} />;
  if (settled) return <ResultBadge result="not_run" />;
  return (
    <>
      <Skeleton className="h-5 w-20 rounded-full" />
      <span className="sr-only">{LIST_WORDS.checking}</span>
    </>
  );
}

/** The one sentence a checked call gets in the list, and on the result card after a demo call. */
export function rowSentence(row: PullRow): string | undefined {
  if (row.verdict === "passed") return row.notes?.includes("no_promises_made") ? LIST_WORDS.noPromises : LIST_WORDS.everyPromiseKept;
  // A Nothing done row already wears the badge, so its line drops the leading "Nothing done." (the report keeps it).
  const words = (text: string | undefined) => (text === undefined ? undefined : plainCodes(text));
  if (row.verdict === "nothing_done") return words((row.lead ?? row.headline ?? "").replace(/^Nothing done\.\s*/, ""));
  return words(row.lead ?? row.headline);
}

function Line({ row, settled, retryFailed, sentenceId }: { row: PullRow; settled: boolean; retryFailed: boolean; sentenceId: string }) {
  if (row.state === "report" && row.checking) {
    return (
      <span id={sentenceId} className="text-sm leading-snug text-report-muted">
        {LIST_WORDS.checkingSchedule}
      </span>
    );
  }
  if (row.state === "report") {
    // The sentence the call screen leads with says what went wrong; a Nothing done call has none and keeps its short
    // line, in quiet type. A Passed call says only what differs from the others: whether there were promises to check. Call experience problems sit under it in the same quiet type, whatever the verdict,
    // so a long sentence is never cut short to make room.
    const quiet = row.verdict === "passed" || row.verdict === "nothing_done";
    const text = rowSentence(row);
    return (
      <>
        <span id={sentenceId} title={text} className={`line-clamp-2 text-sm leading-snug sm:line-clamp-none sm:block sm:truncate ${quiet ? "text-report-muted" : "font-medium text-report-ink"}`}>
          {text}
        </span>
        {row.experienceProblems && row.verdict ? <span className="mt-0.5 block text-[13px] leading-snug text-report-ink-2">{experienceLineFor(row.experienceProblems, row.verdict, row.notes)}</span> : null}
      </>
    );
  }
  if (row.state === "no_content") return <span className="text-sm leading-snug text-report-ink-2">{LIST_WORDS.noTranscript}</span>;
  if (row.state === "error") {
    return (
      <span className="text-sm leading-snug text-report-ink-2">
        {LIST_WORDS.couldntCheck}
        {retryFailed ? ` ${LIST_WORDS.stillCouldnt}` : ""}
      </span>
    );
  }
  return settled ? null : <Skeleton className="w-3/5 max-w-72" />;
}

export function CallRow({ row, timeZone, settled, retrying, retryFailed, onRetry, from, showTime = true, showPlatform = false, source, tag }: Props) {
  // A call read from a file may carry no start time (0): say so rather than print 1970.
  const started = row.startedAt > 0 ? (row.timeZone ? formatCallTime(row.startedAt, row.timeZone, true) : formatCallTime(row.startedAt, timeZone)) : null;
  const query = [source ? `src=${source}` : null, from ? `from=${from}` : null].filter(Boolean).join("&");
  const grid = showTime ? GRID : GRID_NO_TIME;
  const span = showTime ? "col-span-3" : "col-span-2";
  const linked = row.state === "report";
  const sentenceId = useId();
  // A linked row's name is its key words: the verdict, when it started and how long it ran. The sentence is its description,
  // so a screen reader reads a short name first and the long sentence after it, not one name of forty words.
  const length = row.durationMs === null ? null : formatDuration(row.durationMs);
  const linkName = row.checking ? callLinkName(LIST_WORDS.checking, showTime ? started : null, length) : row.verdict ? callLinkName(VERDICT_LABEL[row.verdict], showTime ? started : null, length) : undefined;
  const cells = (
    <>
      {showTime ? <span className="text-sm font-medium tabular-nums">{started ?? "Time unknown"}</span> : null}
      <span className="text-[13px] tabular-nums text-report-muted">
        {row.durationMs === null ? LIST_WORDS.unknownLength : formatDuration(row.durationMs)}
        {tag ? <span className="block text-[13px] leading-snug">{tag}</span> : null}
        {showPlatform && row.platform ? <span className="block text-[13px] leading-snug">{PLATFORM_LABEL[row.platform]}</span> : null}
      </span>
      <span className="justify-self-end sm:justify-self-start">
        <Verdict row={row} settled={settled} />
      </span>
      <span className={`${span} min-w-0 sm:col-span-1`}>
        <Line row={row} settled={settled} retryFailed={retryFailed} sentenceId={sentenceId} />
        {row.file ? <span title={row.file} className="mt-0.5 block truncate text-[13px] leading-snug text-report-muted">{row.file}</span> : null}
      </span>
      {linked ? (
        <ChevronRight aria-hidden className="hidden size-4 text-report-muted sm:block" />
      ) : row.state === "error" && onRetry ? (
        <button
          type="button"
          onClick={() => onRetry(row.callId)}
          disabled={retrying}
          className={`${span} inline-flex min-h-11 items-center justify-center gap-2 justify-self-start rounded-md border border-report-line-strong bg-report-surface px-4 text-sm font-semibold enabled:hover:bg-report-calm-mark focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent disabled:cursor-default disabled:text-report-ink-2 sm:col-span-1`}
        >
          {retrying ? (
            <>
              <span aria-hidden className="report-delayed inline-flex">
                <Loader2 className="size-4 motion-safe:animate-spin" />
              </span>
              {LIST_WORDS.retrying}
            </>
          ) : (
            LIST_WORDS.retry
          )}
        </button>
      ) : null}
    </>
  );

  return (
    <li data-call-id={row.callId} data-state={row.state === "report" ? (row.checking ? "checking" : row.verdict) : row.state} className="border-b border-report-line last:border-b-0">
      {linked ? (
        <a
          href={`/reports/${encodeURIComponent(row.callId)}${query ? `?${query}` : ""}`}
          aria-label={linkName}
          aria-describedby={linkName ? sentenceId : undefined}
          className={`${grid} -outline-offset-2 hover:bg-report-calm-mark/40 focus-visible:outline-2 focus-visible:outline-report-accent`}
        >
          {cells}
        </a>
      ) : (
        <div className={grid}>{cells}</div>
      )}
    </li>
  );
}
