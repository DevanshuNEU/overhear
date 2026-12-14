"use client";

// The report page of a demo call whose clinic schedule has not been read yet. It shows the same checking state as the card on
// the sample list, asks the call's own result route every 3 seconds (which is what makes the read happen when it is due), and
// asks the page to render again once nothing is waiting, so the report appears in place. After five minutes it stops asking and
// renders again: the server then gives the report it has, with its reason.
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { DEMO_CALL_WORDS as WORDS } from "@/app/demoCallWords";
import { CheckingState } from "./CheckingState";

const ASK_MS = 3000;
const GIVE_UP_MS = 5 * 60 * 1000;

type Props = {
  callId: string;
  dueInSec?: number;
  booking?: string;
  /** A local copy: the page itself reads the checks, so asking again is just rendering it again, every 5 seconds, for as long as it is up. */
  refreshOnly?: boolean;
};

const REFRESH_MS = 5000;

export function ReportChecking({ callId, dueInSec, booking, refreshOnly = false }: Props) {
  const router = useRouter();
  const [wait, setWait] = useState(() => ({ dueInSec, receivedAt: Date.now() }));
  const [known, setKnown] = useState(booking);
  const [began] = useState(() => Date.now());
  useEffect(() => {
    if (refreshOnly) {
      const timer = setInterval(() => router.refresh(), REFRESH_MS);
      return () => clearInterval(timer);
    }
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      if (Date.now() - began >= GIVE_UP_MS) return router.refresh();
      try {
        const res = await fetch(`/api/demo-calls/${encodeURIComponent(callId)}`, { cache: "no-store" });
        const body: unknown = await res.json().catch(() => null);
        if (!alive) return;
        if (!res.ok) throw new Error(String(res.status));
        const reads = typeof body === "object" && body !== null && "scheduleReads" in body ? (body as { scheduleReads?: unknown }).scheduleReads : undefined;
        const secs = Array.isArray(reads) ? reads.flatMap((r) => (typeof r?.dueInSec === "number" && Number.isFinite(r.dueInSec) ? [Math.max(0, Math.ceil(r.dueInSec))] : [])) : [];
        if (secs.length === 0) {
          // Nothing is waiting any more: the page renders again with the verdict. If it is still here, it asks once more.
          router.refresh();
        } else {
          setWait({ dueInSec: Math.min(...secs), receivedAt: Date.now() });
          const said = (body as { booking?: unknown }).booking;
          if (typeof said === "string" && said.trim() !== "") setKnown(said);
        }
      } catch {
        // A failed ask is tried again at the same pace; the five minutes end it.
        if (!alive) return;
      }
      timer = setTimeout(ask, ASK_MS);
    };
    timer = setTimeout(ask, ASK_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [callId, router, began, refreshOnly]);
  return (
    <section aria-label={WORDS.yourCall} className="max-w-[640px] py-6">
      <CheckingState booking={known} dueInSec={wait.dueInSec} receivedAt={wait.receivedAt} what="page" />
    </section>
  );
}
