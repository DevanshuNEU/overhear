"use client";

// "How this was checked" on one finding: a quiet control that opens a popover with the rule in one sentence, the steps
// the code took on this finding, and a link to the code. Nothing here is an AI judgement, and it says so. In local
// mode the popover also offers to keep the call as a test, through the same state the header's action uses.
import { useId, useRef, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { Code } from "lucide-react";
import type { ContractId, Detection, Evidence, Finding, Policy } from "@/report/schema";
import { HOW_CHECKED, RULE_SENTENCE } from "@/report/labels";
import { codeUrl, resultWord, ruleTitle, traceOf } from "./checkTrace";
import { useOptionalKeep } from "./KeepAsTest";
import { RESULT_TONE } from "./StatusBadge";

const RESULT_TEXT = { critical: "text-report-critical", warning: "text-report-warning", calm: "text-report-ink", muted: "text-report-ink-2" } as const;
const FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent";

export function HowChecked({ finding, evidence, detections, contract, policy }: { finding: Finding; evidence: Evidence; detections: Detection[]; contract: ContractId; policy?: Policy }) {
  const titleId = useId();
  const [open, setOpen] = useState(false);
  // The report's colours are variables on .report, so the popover is placed inside it, not on the body.
  const [container, setContainer] = useState<HTMLElement | null>(null);
  const keep = useOptionalKeep();
  const keepOpened = useRef(false);
  const trace = traceOf({ finding, evidence, detections, contract, policy });
  const title = ruleTitle(contract);
  const showKeep = keep !== null && keep.phase !== "kept" && keep.phase !== "removing";

  return (
    <span ref={(el) => setContainer(el?.closest<HTMLElement>(".report") ?? null)} className="inline-flex">
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger
          aria-label={`${HOW_CHECKED.trigger}: ${title}`}
          className={`inline-flex min-h-11 items-center rounded-md text-sm text-report-accent underline decoration-dotted underline-offset-4 hover:decoration-solid ${FOCUS}`}
        >
          {HOW_CHECKED.trigger}
        </Popover.Trigger>
        <Popover.Portal container={container}>
          <Popover.Content
            aria-labelledby={titleId}
            side="bottom"
            align="start"
            sideOffset={4}
            collisionPadding={16}
            // Leaving to the Keep panel moves focus there; any other way out puts it back on the trigger.
            onCloseAutoFocus={(e) => {
              if (keepOpened.current) {
                keepOpened.current = false;
                e.preventDefault();
              }
            }}
            style={{ maxHeight: "var(--radix-popover-content-available-height)" }}
            className="z-30 w-[min(420px,calc(100vw-32px))] overflow-y-auto rounded-xl border border-report-line bg-report-surface p-6 text-report-ink outline-none"
          >
            <h4 id={titleId} className="text-base font-semibold">
              {title}
            </h4>
            <p className="mt-1 flex items-center gap-1.5 text-[13px] text-report-muted">
              <Code aria-hidden className="size-3.5 shrink-0" />
              {HOW_CHECKED.noModel}
            </p>
            <p className="mt-4 text-[15px] leading-relaxed text-report-ink">{RULE_SENTENCE[contract]}</p>

            <ol aria-label={HOW_CHECKED.stepsLabel} className="mt-4 space-y-3 border-t border-report-line pt-4 text-[15px] leading-snug">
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

            <div className="mt-4 border-t border-report-line pt-3">
              <a href={codeUrl(contract)} target="_blank" rel="noreferrer" className={`inline-flex min-h-11 items-center rounded-md text-sm text-report-accent underline-offset-2 hover:underline ${FOCUS}`}>
                {HOW_CHECKED.readCode}
              </a>
              {keep && showKeep ? (
                <p className="text-[13px] text-report-ink-2">
                  {HOW_CHECKED.keepPrompt}{" "}
                  <button
                    type="button"
                    onClick={() => {
                      keepOpened.current = true;
                      setOpen(false);
                      keep.openPanel();
                    }}
                    className={`inline-flex min-h-11 items-center rounded-md text-report-accent underline-offset-2 hover:underline ${FOCUS}`}
                  >
                    {HOW_CHECKED.keepAction}
                  </button>
                </p>
              ) : null}
            </div>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    </span>
  );
}
