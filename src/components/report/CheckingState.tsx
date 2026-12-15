"use client";

// What a demo call shows while the clinic's schedule has not been read yet: a quiet "Checking" status, what is already known
// from the call, and a countdown. A normal wait, not a verdict, so no review colour and no verdict words. The status and the
// headline sit in one polite live region that does not change while it is up; the countdown is outside it, so a screen reader
// hears the state once and not every second.
import { useEffect, useState, useSyncExternalStore } from "react";
import { Loader2 } from "lucide-react";
import { DEMO_CALL_WORDS as WORDS } from "@/app/demoCallWords";

const QUERY = "(prefers-reduced-motion: reduce)";

/** True while the person's system asks for less motion. False on the server and where matchMedia is missing. */
function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      if (typeof window.matchMedia !== "function") return () => {};
      const query = window.matchMedia(QUERY);
      query.addEventListener?.("change", onChange);
      return () => query.removeEventListener?.("change", onChange);
    },
    () => typeof window.matchMedia === "function" && window.matchMedia(QUERY).matches,
    () => false,
  );
}

type Props = {
  /** The booking in words ("Friday, December 11 at 4:00 PM with Dr. Osei"), when the call made one and its details are known. */
  booking?: string;
  /** Seconds until the next read was due, when the server said so. Left out when there is nothing to count down to. */
  dueInSec?: number;
  /** The browser's clock (ms) when dueInSec was received, so the countdown carries on between answers. */
  receivedAt?: number;
  /** Which screen says "updates": the card on the sample list or the report page. */
  what?: "card" | "page";
  /** The sentence is the page's h1 (the report page of a call being checked). */
  heading?: boolean;
};

export function CheckingState({ booking, dueInSec, receivedAt, what = "card", heading = false }: Props) {
  const reduce = usePrefersReducedMotion();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const left = dueInSec === undefined ? null : Math.max(0, Math.ceil(dueInSec - (now - (receivedAt ?? now)) / 1000));
  return (
    <div>
      <div role="status" aria-live="polite">
        <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-report-line-strong px-2.5 py-0.5 text-[13px] font-medium text-report-ink-2">
          <Loader2 aria-hidden className={`size-3.5 ${reduce ? "" : "animate-spin"}`} strokeWidth={2.5} />
          {WORDS.checkingStatus}
        </span>
        {heading ? (
          <h1 className="mt-3 max-w-[40ch] font-display text-[26px] font-semibold leading-[1.2] tracking-[-0.01em] sm:text-[34px]">{booking ? WORDS.checkingBooked(booking) : WORDS.checkingUnknown}</h1>
        ) : (
          <p className="mt-4 text-lg font-semibold leading-snug">{booking ? WORDS.checkingBooked(booking) : WORDS.checkingUnknown}</p>
        )}
      </div>
      <p className="mt-3 text-sm text-report-muted">{left === null ? WORDS.scheduleLater : left > 0 ? WORDS.scheduleWait(left, what) : WORDS.scheduleNow}</p>
    </div>
  );
}
