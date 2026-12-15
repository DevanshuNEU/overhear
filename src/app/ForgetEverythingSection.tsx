"use client";

// "Remove everything Overhear saved on this computer", the last section of the local settings page. One button asks first, in
// place (no browser dialog), then sends DELETE /api/local-data with the confirming body. Only the fixed sentences below reach
// the screen, never a body from the server.
import { useEffect, useRef, useState } from "react";
import { CircleAlert, CircleCheck, Loader2 } from "lucide-react";
import { CONFIRM_PHRASE } from "@/local-store/forget-words";

export const FORGET_WORDS = {
  heading: "Remove everything Overhear saved",
  intro: "Use this when you stop using Overhear, or hand this computer to someone else. It removes all of these from this computer:",
  goes: ["Your Retell key", "Your Open Dental keys and the list of doctors read with them", "The schedule checks", "The call-back marks", "The kept tests"],
  stays: "The calls in Retell and the appointments in Open Dental are not touched. Overhear is left as if it had never been set up.",
  button: "Remove everything",
  ask: "Remove everything Overhear saved on this computer? This can’t be undone.",
  confirm: "Yes, remove everything",
  cancel: "Keep it",
  removing: "Removing everything",
  done: "Everything Overhear saved is removed from this computer.",
  doneNext: "Go to your calls to set it up again.",
  failed: "Couldn’t remove everything. Some of what Overhear saved may still be on this computer. Try again, or check that the Overhear folder is yours.",
  serverDown: "Couldn’t reach Overhear on this computer. Check that it is still running, then try again.",
} as const;

type Phase = "idle" | "asking" | "removing" | "done" | "failed" | "down";

const BUTTON =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-md border px-4 text-sm font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent disabled:cursor-default disabled:text-report-muted";

export function ForgetEverythingSection() {
  const [phase, setPhase] = useState<Phase>("idle");
  const touched = useRef(false);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const startButton = useRef<HTMLButtonElement>(null);

  // Focus follows the person: to the confirming button when it appears, back to the first button after a cancel or a failure.
  useEffect(() => {
    if (!touched.current) return;
    if (phase === "asking") confirmButton.current?.focus();
    if (phase === "idle" || phase === "failed" || phase === "down") startButton.current?.focus();
  }, [phase]);

  async function remove() {
    if (phase === "removing") return;
    touched.current = true;
    setPhase("removing");
    try {
      const res = await fetch("/api/local-data", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirm: CONFIRM_PHRASE }),
        cache: "no-store",
      });
      setPhase(res.ok ? "done" : res.status >= 500 ? "failed" : "down");
    } catch {
      setPhase("down");
    }
  }

  const problem = phase === "failed" ? FORGET_WORDS.failed : phase === "down" ? FORGET_WORDS.serverDown : null;

  return (
    <section aria-labelledby="forget-heading" className="mt-14 border-t border-report-line pt-8">
      <h2 id="forget-heading" className="font-display text-xl font-semibold leading-[1.2] tracking-[-0.01em]">
        {FORGET_WORDS.heading}
      </h2>
      <p className="mt-2 text-sm text-report-ink-2">{FORGET_WORDS.intro}</p>
      <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-report-ink-2">
        {FORGET_WORDS.goes.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      <p className="mt-3 text-sm text-report-ink-2">{FORGET_WORDS.stays}</p>

      <div className="mt-5" aria-live="polite">
        {phase === "done" ? (
          <p className="flex items-start gap-2 text-sm">
            <CircleCheck aria-hidden className="mt-0.5 size-4 shrink-0 text-report-accent" />
            <span>
              <strong className="font-semibold">{FORGET_WORDS.done}</strong> {FORGET_WORDS.doneNext}
            </span>
          </p>
        ) : null}
        {problem ? (
          <p id="forget-problem" role="alert" className="mb-3 flex gap-2 text-sm text-report-critical">
            <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
            <strong className="font-semibold">{problem}</strong>
          </p>
        ) : null}
      </div>

      {phase === "asking" || phase === "removing" ? (
        <div role="group" aria-label={FORGET_WORDS.heading} className="flex max-w-[420px] flex-col items-stretch gap-2">
          <p className="m-0 text-sm text-report-ink">{FORGET_WORDS.ask}</p>
          <button
            ref={confirmButton}
            type="button"
            onClick={remove}
            disabled={phase === "removing"}
            className={`${BUTTON} border-report-critical bg-report-critical text-white enabled:hover:brightness-90`}
          >
            {phase === "removing" ? (
              <>
                <span aria-hidden className="report-delayed inline-flex">
                  <Loader2 className="size-4 motion-safe:animate-spin" />
                </span>
                {FORGET_WORDS.removing}
              </>
            ) : (
              FORGET_WORDS.confirm
            )}
          </button>
          <button
            type="button"
            onClick={() => {
              touched.current = true;
              setPhase("idle");
            }}
            disabled={phase === "removing"}
            className={`${BUTTON} border-report-line-strong bg-report-surface enabled:hover:bg-report-canvas`}
          >
            {FORGET_WORDS.cancel}
          </button>
        </div>
      ) : phase === "done" ? null : (
        <button
          ref={startButton}
          type="button"
          onClick={() => {
            touched.current = true;
            setPhase("asking");
          }}
          aria-describedby={problem ? "forget-problem" : undefined}
          className={`${BUTTON} border-report-line-strong bg-report-surface enabled:hover:bg-report-canvas`}
        >
          {FORGET_WORDS.button}
        </button>
      )}
    </section>
  );
}
