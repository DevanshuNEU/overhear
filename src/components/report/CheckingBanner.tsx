"use client";

// The top of the report page of a local call whose booking is still being looked up on the clinic's schedule: the Checking status
// in place of a verdict, a countdown when the next read is soon, and a line saying the verdict comes here. The page renders again
// every 5 seconds for as long as it is up, so the verdict appears in place. The call itself is shown under it.
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { CHECKING_REPORT } from "@/report/labels";
import { CheckingState } from "./CheckingState";

const REFRESH_MS = 5000;

export function CheckingBanner({ dueInSec, booking }: { dueInSec?: number; booking?: string }) {
  const router = useRouter();
  const [receivedAt] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => router.refresh(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [router]);
  return (
    <div data-checking-banner>
      <CheckingState booking={booking} dueInSec={dueInSec} receivedAt={receivedAt} what="page" heading />
      <p className="mt-1 max-w-[62ch] text-sm text-report-muted">{CHECKING_REPORT.note}</p>
    </div>
  );
}
