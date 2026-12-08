"use client";

// "Run it on your own calls.": what to do on the left, the four commands on the right with a Copy button. Long lines
// wrap inside their block, so the clone URL is never clipped on a phone. Copy still copies the original lines.
import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { RUN_COMMANDS, RUN_IT_URL, SAMPLE_WORDS as WORDS } from "./sampleListWords";

const FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent";

/** How long "Copied" stays on the button. */
const COPIED_MS = 2000;

export function RunSection() {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(RUN_COMMANDS.join("\n"));
    } catch {
      return; // The browser refused: say nothing was copied rather than that it was.
    }
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), COPIED_MS);
  }

  return (
    <section id="run" aria-labelledby="run-heading" className="mt-16 scroll-mt-6 border-t border-report-line pt-12 sm:mt-20 sm:pt-16">
      <div className="grid gap-10 lg:grid-cols-2 lg:items-start lg:gap-16">
        <div>
          <h2 id="run-heading" className="font-display text-2xl font-semibold leading-tight tracking-[-0.01em]">
            {WORDS.runHeading}
          </h2>
          <p className="mt-3 max-w-[56ch] text-report-ink-2">{WORDS.runSub}</p>
          <ol className="mt-6 grid gap-3">
            {WORDS.runSteps.map((step, i) => (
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
          <a href={RUN_IT_URL} className={`mt-4 inline-flex min-h-11 items-center rounded-md text-sm font-medium text-report-accent underline underline-offset-2 ${FOCUS}`}>
            {WORDS.fullSetup}
          </a>
        </div>
        <div className="min-w-0">
          <div className="rounded-md border border-report-line-strong bg-report-surface">
            <div className="p-4 sm:p-5">
              {/* tabIndex so the sideways scroll is reachable from the keyboard. */}
              <pre aria-label={WORDS.commandsLabel} tabIndex={0} className={`whitespace-pre-wrap [overflow-wrap:anywhere] rounded font-mono text-sm leading-7 ${FOCUS}`}>
                <code className="[overflow-wrap:anywhere]">{RUN_COMMANDS.join("\n")}</code>
              </pre>
            </div>
            <div className="flex items-center border-t border-report-line px-4 py-2 sm:px-5">
              <button
                type="button"
                onClick={() => void copy()}
                className={`inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-md border border-report-line-strong bg-report-surface px-3 text-sm font-semibold hover:bg-report-calm-mark ${FOCUS}`}
              >
                {copied ? <Check aria-hidden className="size-4" /> : <Copy aria-hidden className="size-4" />}
                {copied ? WORDS.copied : WORDS.copy}
              </button>
              <span role="status" className="sr-only">
                {copied ? WORDS.copied : ""}
              </span>
            </div>
            <p className="border-t border-report-line px-4 py-3 text-sm text-report-muted sm:px-5">
              {WORDS.ciBefore}
              <code className="font-mono text-[13px] text-report-ink-2">{WORDS.ciCommand}</code>
              {WORDS.ciAfter}
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}
