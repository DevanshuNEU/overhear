// The lanes of a finding: what was asked, what the agent said, what the system did. Each lane is a
// list of seqs into the evidence, turned into plain lines. Raw payloads stay behind a disclosure.
import { useId } from "react";
import type { ReactNode } from "react";
import type { Detection, Evidence, Item } from "@/report/schema";
import { BACKEND_LOG_TAG, LANE_LABEL, NOTHING_DID, WHOLE_TURN, showTimeInCall } from "@/report/labels";
import { describeActions } from "./describe";
import { formatClock } from "./format";
import { markQuotesReadable, windowAround } from "./highlight";
import { RawDetail } from "./RawDetail";

type Turn = Extract<Item, { kind: "turn" }>;

function itemsAt(evidence: Evidence, seqs: number[]): Item[] {
  const bySeq = new Map(evidence.items.map((it) => [it.seq, it]));
  return seqs.flatMap((s) => bySeq.get(s) ?? []);
}

function Lane({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  return (
    <div role="group" aria-labelledby={id} className="min-w-0">
      <p id={id} className="mb-2 text-[13px] font-medium text-report-muted">
        {label}{" "}
      </p>
      {children}
    </div>
  );
}

// The link is a box of at least 24 by 24 (WCAG 2.5.8), and 44 on a coarse pointer. The extra height is taken back with
// negative margins, and the extra width on a coarse pointer with padding and matching negative margins, so the number
// sits where it sat and the line around it keeps its height. It looks the same as a link of its own size.
const TIME_LINK =
  "mr-1 -my-1 inline-flex min-h-6 min-w-6 items-center justify-center rounded text-[13px] tabular-nums text-report-accent underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent pointer-coarse:-my-3.5 pointer-coarse:-ml-2.5 pointer-coarse:-mr-0.5 pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:px-2.5";

/** A turn's time. With `jump` it is the link to that turn in the call, named for the moment it shows. */
function Time({ sec, seq, jump }: { sec: number | null; seq: number; jump: boolean }) {
  if (sec === null) return null;
  const clock = formatClock(sec);
  if (!jump) return <span className="mr-1 text-[13px] tabular-nums text-report-muted">{clock}</span>;
  return (
    <a
      href={`#item-${seq}`}
      aria-label={showTimeInCall(clock)}
      className={TIME_LINK}
    >
      {clock}
    </a>
  );
}

function Turns({ turns, quotes, markClass, hideWholeTurn = false, jump = false }: { turns: Turn[]; quotes?: Map<number, string[]>; markClass: string; hideWholeTurn?: boolean; jump?: boolean }) {
  return (
    <div className="space-y-3">
      {turns.map((t, i) => {
        const claim = quotes?.get(t.seq) ?? [];
        // Show the claim and the sentence either side. The whole turn waits behind a disclosure.
        const window = windowAround(t.text, claim);
        return (
          <div key={i} className="text-[15px] leading-relaxed">
            <p className="break-words">
              <Time sec={t.startSec} seq={t.seq} jump={jump} />{" "}
              <span data-preview>{markQuotesReadable(window ? window.text : t.text, claim, markClass)}</span>
            </p>
            {window && !hideWholeTurn ? (
              <details className="mt-1">
                <summary className="inline-block cursor-pointer rounded py-0.5 text-[13px] text-report-muted hover:text-report-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent">
                  {WHOLE_TURN}
                </summary>
                <p className="mt-1 break-words text-report-ink-2">{markQuotesReadable(t.text, claim, markClass)}</p>
              </details>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

const turnsOf = (items: Item[], role: Turn["role"]) => items.filter((it): it is Turn => it.kind === "turn" && it.role === role);

export function AskedLane({ evidence, seqs, jump = false }: { evidence: Evidence; seqs: number[]; jump?: boolean }) {
  const turns = turnsOf(itemsAt(evidence, seqs), "caller");
  if (turns.length === 0) return null;
  return (
    <Lane label={LANE_LABEL.asked}>
      <Turns turns={turns} markClass="" jump={jump} />
    </Lane>
  );
}

export function SaidLane({
  evidence,
  seqs,
  detections,
  markClass,
  hideWholeTurn = false,
  jump = false,
}: {
  evidence: Evidence;
  seqs: number[];
  detections: Detection[];
  markClass: string;
  /** Each turn's time links to that turn in the call. */
  jump?: boolean;
  /** Leave out the "Whole turn" disclosure, for a card that shows only the sentence around the claim. */
  hideWholeTurn?: boolean;
}) {
  const turns = turnsOf(itemsAt(evidence, seqs), "agent");
  if (turns.length === 0) return null;
  const quotes = new Map<number, string[]>();
  for (const d of detections) quotes.set(d.seq, [...(quotes.get(d.seq) ?? []), d.quote]);
  return (
    <Lane label={LANE_LABEL.said}>
      <Turns turns={turns} quotes={quotes} markClass={markClass} hideWholeTurn={hideWholeTurn} jump={jump} />
    </Lane>
  );
}

/** What the system did, one line per action. A tool call and its result are one line, with the raw record on the same line. */
export function DidLane({ evidence, seqs, hideWhenEmpty = false, absence, lead, tz }: { tz?: string; evidence: Evidence; seqs: number[]; hideWhenEmpty?: boolean; absence?: ReactNode; /** One line above the rows that says the decisive fact, such as what was booked. */ lead?: string }) {
  const lines = describeActions(evidence, seqs, tz);
  if (lines.length === 0 && hideWhenEmpty) return null;
  return (
    <Lane label={LANE_LABEL.did}>
      {lead ? (
        <p data-did-lead className="mb-2 text-[15px] font-medium leading-relaxed">
          {lead}
        </p>
      ) : null}
      {lines.length === 0 ? (
        (absence ?? <p className="text-[15px] text-report-ink-2">{NOTHING_DID}</p>)
      ) : (
        <ol className="space-y-2">
          {lines.map((l, i) => (
            <li key={i} className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <span data-line className="min-w-0 [overflow-wrap:anywhere] text-[15px] leading-relaxed">
                {l.line}
              </span>
              {l.backend ? <span className="rounded bg-report-accent-tint px-1.5 text-[12px] text-report-accent">{BACKEND_LOG_TAG}</span> : null}
              <RawDetail raw={l.raw} inline />
            </li>
          ))}
        </ol>
      )}
    </Lane>
  );
}
