// A quiet line under the local nav: whether Open Dental keys are saved, with a link to where they are set. Shown on the
// call list and the call-back list in local mode. `connected` comes from the server page, so the line costs no request.
import Link from "next/link";

export const OPEN_DENTAL_LINE_WORDS = {
  connected: "Open Dental: connected.",
  notConnected: "Open Dental: not connected. Connect it to check bookings against the schedule.",
  linkConnected: "Open Dental settings",
  linkNotConnected: "Connect Open Dental",
  href: "/settings/open-dental",
} as const;

export function OpenDentalLine({ connected }: { connected: boolean }) {
  return (
    <p className="-mt-2 mb-6 text-[13px] text-report-muted">
      {connected ? OPEN_DENTAL_LINE_WORDS.connected : OPEN_DENTAL_LINE_WORDS.notConnected}{" "}
      <Link href={OPEN_DENTAL_LINE_WORDS.href} className="font-medium text-report-ink-2 underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent">
        {connected ? OPEN_DENTAL_LINE_WORDS.linkConnected : OPEN_DENTAL_LINE_WORDS.linkNotConnected}
      </Link>
    </p>
  );
}
