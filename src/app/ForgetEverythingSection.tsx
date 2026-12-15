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
  stays: "The calls in Retell and the appointments in Open Dental are not touched. Your policy file (policy.json) and any other files you keep in that folder stay.",
  button: "Remove everything",
  ask: "Remove everything Overhear saved on this computer? This can’t be undone.",
  confirm: "Yes, remove everything",
  cancel: "Keep it",
  removing: "Removing everything",
  done: "Everything Overhear saved is removed from this computer.",
  doneNext: "Go to your calls to set it up again.",
  failed: "Couldn’t remove everything. Some of what Overhear saved may still be on this computer. Try again, or check that the Overhear folder is yours.",
  failedNothing: "Couldn’t remove anything. Check that the Overhear folder is yours and closed to other users, then try again.",
  refused: "Overhear didn’t accept the request. Reload this page, then try again.",
  serverDown: "Couldn’t reach Overhear on this computer. Check that it is still running, then try again.",
} as const;

/** The groups the route can name, in plain words. */
const GROUP_WORDS: Record<string, string> = {
  retell_key: "your Retell key",
  open_dental_keys: "your Open Dental keys",
  checks: "the schedule checks",
  call_backs: "the call-back marks",
  kept_tests: "the kept tests",
};

/** "a", "a and b", "a, b and c". */
function listOf(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** The sentence for a failed removal that names what is still there, from the route's `failed` list. Null when it names none we know. */
export function failedSentence(failed: unknown): string | null {
  if (!Array.isArray(failed)) return null;
  const names = Object.keys(GROUP_WORDS).filter((g) => failed.includes(g));
  if (names.length === 0) return null;
  if (names.length === Object.keys(GROUP_WORDS).length) return FORGET_WORDS.failedNothing;
  return `Couldn’t remove ${listOf(names.map((g) => GROUP_WORDS[g]))}. Everything else is gone.`;
}

type Phase = "idle" | "asking" | "removing" | "done" | "failed" | "refused" | "down";

const BUTTON =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-md border px-4 text-sm font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent disabled:cursor-default disabled:text-report-muted";

/** The groups that are gone after an answer from the route: all of them on success; on a partial failure, those not named in `failed`. */
export function goneGroups(ok: boolean, body: unknown): string[] {
  const all = Object.keys(GROUP_WORDS);
  if (ok) return all;
  const { failed, removed } = typeof body === "object" && body !== null ? (body as { failed?: unknown; removed?: unknown }) : {};
  if (Array.isArray(failed) && failed.length > 0) return all.filter((g) => !failed.includes(g));
  return Array.isArray(removed) ? all.filter((g) => removed.includes(g)) : [];
}

export function ForgetEverythingSection({ onRemoved }: { onRemoved?: (gone: string[]) => void } = {}) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [failedText, setFailedText] = useState<string>(FORGET_WORDS.failed);
  const touched = useRef(false);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const startButton = useRef<HTMLButtonElement>(null);

  // Focus follows the person: to the confirming button when it appears, back to the first button after a cancel or a failure.
  useEffect(() => {
    if (!touched.current) return;
    if (phase === "asking") confirmButton.current?.focus();
    if (phase === "idle" || phase === "failed" || phase === "refused" || phase === "down") startButton.current?.focus();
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
      if (res.ok) {
        setPhase("done");
        onRemoved?.(goneGroups(true, null));
      } else if (res.status >= 500) {
        const body: unknown = await res.json().catch(() => null);
        const gone = goneGroups(false, body);
        if (gone.length > 0) onRemoved?.(gone);
        const named = typeof body === "object" && body !== null ? failedSentence((body as { failed?: unknown }).failed) : null;
        setFailedText(named ?? FORGET_WORDS.failed);
        setPhase("failed");
      } else {
        // Overhear answered, so it is running: it refused this request.
        setPhase("refused");
      }
    } catch {
      setPhase("down");
    }
  }

  const problem = phase === "failed" ? failedText : phase === "refused" ? FORGET_WORDS.refused : phase === "down" ? FORGET_WORDS.serverDown : null;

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
