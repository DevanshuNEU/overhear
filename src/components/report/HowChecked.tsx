"use client";

// "How this was checked" on one rule: a quiet disclosure, closed until asked, after the rule's last finding. It holds the
// rule in one sentence, the steps the code took across all of the rule's findings in time order, and a link to the
// code. Nothing here is an AI judgement, and it says so. In local mode it also offers to keep the call as a test,
// through the same state the header's action uses.
import { useId } from "react";
import { ChevronRight, Code } from "lucide-react";
import type { ContractId, Detection, Evidence, Finding, Policy, Result } from "@/report/schema";
import { HOW_CHECKED, RULE_SENTENCE } from "@/report/labels";
import { codeUrl, mergedTrace, resultWord, ruleTitle } from "./checkTrace";
import { useOptionalKeep } from "./KeepAsTest";
import { RESULT_TONE } from "./StatusBadge";

const RESULT_TEXT = { critical: "text-report-critical", warning: "text-report-warning", calm: "text-report-ink", muted: "text-report-ink-2" } as const;
const FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent";

export function HowChecked({
  findings,
  result,
  evidence,
  detections,
  contract,
  policy,
}: {
  findings: Finding[];
  result: Result;
  evidence: Evidence;
  detections: Detection[];
  contract: ContractId;
  policy?: Policy;
}) {
  const titleId = useId();
  const keep = useOptionalKeep();
  const trace = mergedTrace({ findings, evidence, detections, contract, policy, result });
  const title = ruleTitle(contract);
  const showKeep = keep !== null && keep.phase !== "kept" && keep.phase !== "removing";

  return (
    <details className="group mt-2 border-t border-report-line">
      <summary
        aria-label={`${HOW_CHECKED.trigger}: ${title}`}
        className={`flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-md text-sm font-medium text-report-accent hover:underline ${FOCUS} [&::-webkit-details-marker]:hidden`}
      >
        <ChevronRight aria-hidden className="size-4 shrink-0 text-report-accent transition-transform group-open:rotate-90 motion-reduce:transition-none" />
        {HOW_CHECKED.trigger}
      </summary>
      <div aria-labelledby={titleId} role="group" className="pb-2 pl-6 text-report-ink">
        <span id={titleId} className="sr-only">
          {`${HOW_CHECKED.trigger}: ${title}`}
        </span>
        <p className="flex items-center gap-1.5 text-[13px] text-report-muted">
          <Code aria-hidden className="size-3.5 shrink-0" />
          {HOW_CHECKED.noModel}
        </p>
        <p className="mt-3 max-w-[62ch] text-[15px] leading-relaxed text-report-ink">{RULE_SENTENCE[contract]}</p>

        <ol aria-label={HOW_CHECKED.stepsLabel} className="mt-4 max-w-[62ch] space-y-3 border-t border-report-line pt-4 text-[15px] leading-snug">
          {trace.steps.map((s, i) => (
            <li key={i} className="grid grid-cols-[2.5rem_minmax(0,1fr)] gap-x-3">
              <span className="tabular-nums text-report-muted">{s.time ?? ""}</span>
              <span className="[overflow-wrap:anywhere]">{s.text}</span>
            </li>
          ))}
          <li className="grid grid-cols-[2.5rem_minmax(0,1fr)] gap-x-3">
            <span aria-hidden />
            <span>
              <span className={`font-semibold ${RESULT_TEXT[RESULT_TONE[trace.result]]}`}>{resultWord(trace.result)}</span>
              {trace.missing ? <span className="mt-1 block text-report-ink-2 [overflow-wrap:anywhere]">{trace.missing}</span> : null}
            </span>
          </li>
        </ol>

        <div className="mt-3 border-t border-report-line pt-1">
          <a href={codeUrl(contract)} target="_blank" rel="noreferrer" className={`inline-flex min-h-11 items-center rounded-md text-sm text-report-accent underline-offset-2 hover:underline ${FOCUS}`}>
            {HOW_CHECKED.readCode}
          </a>
          {keep && showKeep ? (
            <p className="text-[13px] text-report-ink-2">
              {HOW_CHECKED.keepPrompt}{" "}
              <button type="button" onClick={() => keep.openPanel()} disabled={keep.phase !== "closed" && keep.phase !== "open"} className={`inline-flex min-h-11 items-center rounded-md text-report-accent underline-offset-2 enabled:hover:underline disabled:cursor-default disabled:text-report-ink-2 ${FOCUS}`}>
                {HOW_CHECKED.keepAction}
              </button>
            </p>
          ) : null}
        </div>
      </div>
    </details>
  );
}
