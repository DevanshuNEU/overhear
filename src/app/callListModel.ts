// What the call list works out from a pull's rows, apart from how it looks: counts, which rows go on top, and
// how a call's time reads. Pure, so each rule has a test of its own.
import type { PullRow } from "@/pull/pull";
import { zoneLabel } from "@/lib/zone-label";
import { VERDICTS, type Verdict } from "@/report/schema";

export type Counts = {
  total: number;
  failed: number;
  needsReview: number;
  passed: number;
  /** Calls where the caller said almost nothing and the agent took no action. */
  nothingDone: number;
  /** Calls with no transcript, so there was nothing to check. */
  noContent: number;
  /** Calls Overhear could not fetch or check. */
  errored: number;
  /** Calls still waiting for their turn. */
  pending: number;
  /** Calls whose booking Overhear is still looking up on the clinic's schedule: no verdict yet, so they are in no verdict count. */
  checking: number;
};

export function countRows(rows: PullRow[]): Counts {
  const counts: Counts = { total: rows.length, failed: 0, needsReview: 0, passed: 0, nothingDone: 0, noContent: 0, errored: 0, pending: 0, checking: 0 };
  for (const row of rows) {
    if (row.state === "pending") counts.pending++;
    else if (row.state === "no_content") counts.noContent++;
    else if (row.state === "error") counts.errored++;
    else if (row.checking === true) counts.checking++;
    else if (row.verdict === "failed") counts.failed++;
    else if (row.verdict === "needs_review") counts.needsReview++;
    else if (row.verdict === "nothing_done") counts.nothingDone++;
    else counts.passed++;
  }
  return counts;
}

/** Where a row sorts among those that need a look: failed first, then needs review. Null for the rest. A call that did not load keeps its place and its Retry. */
function attentionRank(row: PullRow): number | null {
  if (row.state !== "report") return null;
  if (row.verdict === "failed") return 0;
  if (row.verdict === "needs_review") return 1;
  return null;
}

/** Failed and needs-review rows go first, in rank order; every other row keeps the order Retell listed them in (newest first), except that Nothing done calls sit after the rest. */
export function splitRows(rows: PullRow[]): { attention: PullRow[]; rest: PullRow[] } {
  const ranked = rows.map((row, index) => ({ row, index, rank: attentionRank(row) }));
  const attention = ranked.filter((r) => r.rank !== null).sort((a, b) => (a.rank as number) - (b.rank as number) || a.index - b.index);
  const settled = (row: PullRow) => (row.state === "report" && row.verdict === "nothing_done" ? 1 : 0);
  const rest = ranked.filter((r) => r.rank === null).sort((a, b) => settled(a.row) - settled(b.row) || a.index - b.index);
  return { attention: attention.map((r) => r.row), rest: rest.map((r) => r.row) };
}

/** What the list shows: every call, or only the calls with one verdict. In the address as ?show=, and as ?from= on a report. */
export type Filter = "all" | Verdict;

/** The filter an address asks for. Anything it does not know, or nothing, means All. */
export function parseFilter(value: string | null | undefined): Filter {
  return (VERDICTS as readonly string[]).includes(value ?? "") ? (value as Verdict) : "all";
}

/** The rows a filter keeps, in the order the list shows them. All is the two groups one after the other (attention, then the rest). A verdict keeps its calls in that same order. Calls that could not be checked, or have no transcript, belong to All only. */
export function filterRows(rows: PullRow[], filter: Filter): PullRow[] {
  const { attention, rest } = splitRows(rows);
  const ordered = [...attention, ...rest];
  return filter === "all" ? ordered : ordered.filter((row) => row.state === "report" && row.verdict === filter);
}

/** A call's start as "Nov 6, 15:42" in the reader's zone (or the one given). With `named`, the zone is said too: "Nov 6, 15:42 UTC". Null when the time cannot be printed. */
export function formatCallTime(ms: number, timeZone?: string, named = false): string | null {
  try {
    const text = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone }).format(ms);
    return named ? `${text} ${zoneLabel(ms, timeZone)}` : text;
  } catch {
    return null;
  }
}

/** Whole seconds until the pause ends, at least 1 while it lasts. */
export function secondsLeft(until: number, now: number): number {
  return Math.max(1, Math.ceil((until - now) / 1000));
}
