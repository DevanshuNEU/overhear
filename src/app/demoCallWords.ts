// Every word the live demo call band says, on the hosted sample list. Real apostrophes, no dashes, sentence case.
// The verdict itself comes from the call row (src/report/labels.ts).

export const DEMO_CALL_WORDS = {
  // The idle band: a heading, a lead and three steps on the left; the test patient to call as, on a sheet, on the right.
  heading: "Call our demo agent. Get your own report in seconds.",
  lead: "Riley answers the phone at Northwind Family Clinic. Talk to her from your browser, then see what Overhear finds in your call.",
  steps: (patient: string) => [
    { bold: "Call Riley", rest: " from this page. Calls end after 5 minutes." },
    { bold: "Book, move or cancel", rest: ` an appointment as ${patient}, a test patient.` },
    { bold: "Hang up.", rest: " Your report appears here a few seconds later." },
  ],
  call: "Call the demo agent",
  usesMic: "Works in Safari and Chrome on a phone. Your browser will ask to use the microphone.",
  recorded: "Retell records demo calls, so use the test patient.",
  privacySummary: "What happens to your call",
  privacy: "The demo clinic logs each request for a day. Overhear keeps your call in memory for an hour and shows it only to you.",

  // The sheet: kept on screen for the whole call, because the caller reads it while talking.
  sheetLabel: "Keep this open on the call",
  sheetKicker: "Call as this test patient",
  born: (date: string) => `Born ${date}`,
  spellLine: (name: string) => `If asked to spell it: ${hyphenSpelling(name)}.`,
  doctorsTerm: "Doctors",
  timesTerm: "Times",
  times: "Eastern Time. The clinic is in New York.",
  cantTerm: "Riley can’t",
  cant: "Give medical advice or transfer calls.",
  cantHero: "In September she promised a transfer anyway. That’s the call at the top of this page.",
  morePatients: (n: number) => (n === 1 ? "One more test patient" : `${n} more test patients`),
  patientLine: (name: string, born: string) => `${name}, born ${born}`,
  spellName: "If the agent can’t find the file, it will ask you to spell the name.",

  asking: "Allow the microphone to start",
  micBlocked: "Your browser blocked the microphone. Allow it for this site, then try again.",
  tryAgain: "Try again",
  connecting: "Connecting",

  live: "On the call with the demo agent",
  hangUp: "Hang up",
  elapsedLabel: "Time on the call",

  checking: "Checking your call",
  yourCall: "Your call",
  callAgain: "Call again",
  openYourReport: "Open your report",
  // While the practice schedule has not been read yet. A normal wait, so no verdict words and no review colours.
  checkingStatus: "Checking",
  checkingBooked: (booking: string) => `Booked for ${booking}. Checking the clinic’s schedule.`,
  checkingUnknown: "Checking the clinic’s schedule.",
  scheduleWait: (seconds: number, what: "card" | "page" = "card") => `The clinic’s schedule is checked in ${seconds} ${seconds === 1 ? "second" : "seconds"}. This ${what} updates.`,
  scheduleNow: "Checking the clinic’s schedule now.",
  // When the next read is not soon (a clinic that did not answer is asked again after a while).
  scheduleLater: "This page updates when the clinic’s schedule has been checked.",
  noPromiseNudge: "Nothing was confirmed on this call, so there was no promise to check. Call again and book an appointment to see one checked.",

  didNotConnect: "The call did not connect, so there is nothing to check.",
  timeout: "Retell has not finished processing your call. Check again in a minute.",
  checkAgain: "Check again",
  busy: (minutes: number) => `The demo is busy. Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}, or open a sample call above.`,
  ownerSignedIn: "You’re signed in as the owner for 12 hours. Your calls skip the visitor limits.",
  error: "Something went wrong on our side. Try again.",
} as const;

/** A name spelled for the line under the birth date: hyphen-joined letters, a comma between first and last name ("A-I-S-H-A, R-A-H-M-A-N"). */
export function hyphenSpelling(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const letters = (w: string) => [...w.replace(/[^\p{L}]/gu, "").toUpperCase()].join("-");
  const first = parts[0] ?? "";
  const rest = parts.slice(1).join("");
  return rest ? `${letters(first)}, ${letters(rest)}` : letters(first);
}

/** A YYYY-MM-DD date in words (August 17, 1991), read as UTC so no time zone shifts the day. */
export function bornInWords(dob: string): string {
  return new Date(`${dob}T00:00:00Z`).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
}

/** The minutes to wait, from the seconds the server says, never less than 1. */
export function busyMinutes(retryAfterSeconds: unknown): number {
  return typeof retryAfterSeconds === "number" && Number.isFinite(retryAfterSeconds) ? Math.max(1, Math.ceil(retryAfterSeconds / 60)) : 1;
}

/** Seconds on the call as m:ss. */
export function formatElapsed(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
