// Every word the "Patients to call back" list shows that comes from a report, in one place. The page (a later change) adds
// its own chrome, such as buttons and group headings; the sentences about one booking are here. No dashes of any width.

const ONE_TO_TWELVE = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const count = (n: number): string => ONE_TO_TWELVE[n] ?? String(n);
const plural = (n: number, unit: string): string => `${count(n)} ${unit}${n === 1 ? "" : "s"}`;

/** A gap between two times as "one hour", "30 minutes" or "1 hour 30 minutes". */
export function spanWords(minutes: number): string {
  const m = Math.abs(Math.round(minutes));
  if (m < 60) return `${m} minute${m === 1 ? "" : "s"}`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest === 0 ? plural(h, "hour") : `${h} hour${h === 1 ? "" : "s"} ${rest} minutes`;
}

/** What the schedule showed, in one sentence, by kind of mismatch. */
export const SCHEDULE_WORDS = {
  neverMade: "Nothing at that time. The booking was never made.",
  removed: "The booking was made, then taken off the schedule.",
  bookingFailed: "The booking failed during the call.",
  /** Not a booking: no schedule to read, so these say what the call record shows. */
  transferNotMade: "The agent said it would transfer the call. No transfer happened.",
  promiseNotKept: "The agent said the change was made. The call record shows none.",
  /** "Booked twice: 9:00 AM and 9:30 AM." The times are in schedule order. One shared time reads "Booked twice at 9:00 AM." */
  bookedTwice: (times: string[]): string => {
    const distinct = [...new Set(times)];
    if (distinct.length === 0) return "Booked twice.";
    if (distinct.length === 1) return `Booked twice at ${distinct[0]}.`;
    return `Booked twice: ${distinct.slice(0, -1).join(", ")} and ${distinct.at(-1)}.`;
  },
  /** "With Dr. Torres instead." With no name for the provider on the schedule: "With another provider instead." */
  withProvider: (name: string | null): string => `With ${name ?? "another provider"} instead.`,
  /** "At 3:00 PM instead, one hour later." With no way to say how far apart: "At 3:00 PM instead." */
  atTimeInstead: (time: string, deltaMinutes: number | null): string => {
    if (deltaMinutes === null || deltaMinutes === 0) return `At ${time} instead.`;
    return `At ${time} instead, ${spanWords(deltaMinutes)} ${deltaMinutes > 0 ? "later" : "earlier"}.`;
  },
  /** The booking sits on another day: "On Tuesday, December 15 at 3:00 PM instead." */
  onDayInstead: (dateTime: string): string => `On ${dateTime} instead.`,
  timeUnknown: "At a different time instead.",
} as const;

/** The short reasons a booking could not be checked yet, by what stopped the check. */
export const COULDNT_CHECK_WORDS = {
  /** The call's booking is still being looked up on the schedule. A wait, not a problem. */
  checking: "Checking the schedule.",
  /** No Open Dental keys are saved, so the booking cannot be looked up. */
  notConnected: "Open Dental isn't connected.",
  readFailed: "Open Dental didn't answer.",
  pending: "Too soon after the call to tell.",
  notRead: "The schedule hasn't been read yet.",
  providerUnknown: "Couldn't match the doctor's name to the schedule.",
  zoneDoubt: "The time zone is in doubt.",
  otherPatient: "The record on the schedule may belong to another patient.",
  scheduleReset: "The schedule was reset after the call, so Overhear can't tell.",
  recordChanged: "The record changed after the call.",
  noRecord: "The call gave no booking number to look up.",
  oldRecord: "The booking number points to a record made before the call.",
  callRecord: "The call's record is incomplete.",
  unclear: "The schedule's answer was unclear.",
} as const;

/** The urgent badge words. */
export const URGENCY_WORDS = { today: "Visit today", tomorrow: "Visit tomorrow" } as const;
