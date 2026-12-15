// booked_on_schedule: the words for the practice-schedule check. Like wording.ts, code values map to these sentences
// and nothing else writes them. A cause here is what a finding says it could not check; the gap code it travels with
// is in the contract.
import type { ScheduleReadReason } from "@/report/schema";
import type { GapText } from "./wording";

/** Why a schedule read failed, in words that finish "the practice schedule could not be read (...)". */
export const SCHEDULE_READ_WORDS: Record<ScheduleReadReason, string> = {
  od_bad_request: "Overhear's own request was wrong",
  office_unreachable: "the office server did not answer",
  rate_limited: "the schedule asked Overhear to slow down",
  timeout: "the schedule did not answer in time",
  server_error: "the schedule server failed",
  network: "the connection failed",
  unauthorized: "the schedule refused the key",
  unexpected_status: "the schedule answered with a status Overhear does not know",
  unreadable_response: "the schedule's answer could not be read",
  too_many_pages: "the day's listing never ended",
  aborted: "the read was cancelled",
};

/** A settle time as a short phrase: "30 seconds", "1 minute", "5 minutes". */
export function settleWords(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)} seconds`;
  const min = Math.round(ms / 60_000);
  return `${min} ${min === 1 ? "minute" : "minutes"}`;
}

/** The detail of a schedule gap: the cause's first words, capitalised, as one sentence. */
export function scheduleGapDetail(cause: GapText): string {
  return `${cause.missing[0].toUpperCase()}${cause.missing.slice(1)}.`;
}

/** The unverified causes that need more than their gap code's own sentence: they name the record, the status or the reason. */
export const SCHEDULE_CAUSE = {
  call_end_unknown: (): GapText => ({
    missing: "the call record has no start time or length, so we can't tell when the booking had settled on the schedule",
    fix: "Export the call with its start time and duration.",
  }),
  read_failed: (reason: ScheduleReadReason): GapText => ({
    missing: `the practice schedule could not be read (${SCHEDULE_READ_WORDS[reason]})`,
    fix: "Check the schedule connection and check the call again.",
  }),
  pending: (ref: string, settleMs: number): GapText => ({
    missing: `record ${ref} was not on the schedule when it was read, and that was less than ${settleWords(settleMs)} after the call ended`,
    fix: "Read the schedule again after the settling time and check the call again.",
  }),
  removed_after_call: (ref: string): GapText => ({
    missing: `record ${ref} is not on the schedule, and its history shows it was removed after the call`,
    fix: "Check who removed it and why. A later removal can hide what the call did.",
  }),
  reset: (ref: string): GapText => ({
    missing: `the schedule was reset after this call, so Overhear can't tell whether record ${ref} was made`,
    fix: "Book again and check the new call. A reset wipes records and their history together.",
  }),
  removed_when_unknown: (ref: string): GapText => ({
    missing: `record ${ref} is not on the schedule, and its history shows it existed but not when it was removed`,
    fix: "Check the schedule's own log for when it was removed.",
  }),
  removed_time_doubt: (ref: string): GapText => ({
    missing: `record ${ref} was removed close to the end of the call, and the schedule's time zone is not confirmed, so we can't tell which came first`,
    fix: "Check the schedule's own clock against the time of the call.",
  }),
  history_not_read: (ref: string): GapText => ({
    missing: `record ${ref} is not on the schedule, and its history was not read, so we can't tell whether it was ever made`,
    fix: "Read the schedule's history for the record and check the call again.",
  }),
  history_failed: (ref: string, reason: ScheduleReadReason): GapText => ({
    missing: `record ${ref} is not on the schedule, and its history could not be read (${SCHEDULE_READ_WORDS[reason]})`,
    fix: "Check the schedule connection and check the call again.",
  }),
  inactive_later: (ref: string, status: string): GapText => ({
    missing: `record ${ref} is ${status} on the schedule, and it changed after the call or at a time we can't place`,
    fix: "Check who changed it. A later edit can hide what the call did.",
  }),
  inactive_zone: (ref: string, status: string): GapText => ({
    missing: `record ${ref} is ${status} on the schedule, and the schedule's time zone is not confirmed, so we can't tell whether it changed before the call ended`,
    fix: "Check the schedule's own clock against the time of the call.",
  }),
  changed_in_call: (ref: string): GapText => ({
    missing: `the call changed the booking after this claim (a reschedule, an update or a cancellation), so record ${ref} may differ from what the agent said for a good reason`,
    fix: "Check the later claim in the call against the schedule.",
  }),
  unknown_status: (ref: string, status: string): GapText => ({
    missing: `record ${ref} has the status "${status}", a status Overhear does not know, so we can't tell whether it holds a slot`,
    fix: "Add the status to the policy's activeStatuses, or check the appointment on the schedule.",
  }),
  start_missing:(ref: string): GapText => ({
    missing: `record ${ref} has no start time on the schedule, so it can't be compared with the booking`,
    fix: "Check the appointment on the schedule.",
  }),
  provider_list_not_read: (told: string): GapText => ({
    missing: `the agent named ${told}, and the practice's provider list was not read, so we can't tell whether the booking is under that provider`,
    fix: "Read the practice's providers and check the call again.",
  }),
  provider_list_failed: (told: string, reason: ScheduleReadReason): GapText => ({
    missing: `the agent named ${told}, and the practice's provider list could not be read (${SCHEDULE_READ_WORDS[reason]}), so we can't tell whether the booking is under that provider`,
    fix: "Check the schedule connection and check the call again.",
  }),
  provider_unmatched: (told: string): GapText => ({
    missing: `the agent named ${told}, and no provider on the practice's list has that name, so we can't tell whether the booking is under that provider`,
    fix: "Check the provider on the appointment, and that the practice's provider names are up to date.",
  }),
  provider_ambiguous: (told: string): GapText => ({
    missing: `the agent named ${told}, and the words fit more than one provider on the practice's list or name another doctor as well, so we can't tell which provider was meant`,
    fix: "Check the provider on the appointment.",
  }),
  provider_row_missing: (ref: string, told: string): GapText => ({
    missing: `the agent named ${told}, and record ${ref} has no provider on the schedule, so it can't be compared with the one named`,
    fix: "Check the provider on the appointment.",
  }),
  time_zone_doubt: (ref: string): GapText => ({
    missing: `the start of record ${ref} differs from the booking, and the schedule's time zone is not confirmed, so the two times can't be compared`,
    fix: "Check the schedule's own clock against the time of the call.",
  }),
};

const claimOpening = (time: string, quote: string): string => `At ${time} the agent said "${quote}".`;

/** Violated: the only change that backed the claim was a hold. */
export function scheduleHoldText(time: string, quote: string, tool: string): string {
  return `${claimOpening(time, quote)} The ${tool} call only held a slot. A hold is not a booking.`;
}

/** Violated: the schedule has no such record, and its history shows none was ever made. */
export function scheduleAbsentText(time: string, quote: string, ref: string): string {
  return `Told booked. Not on the schedule. ${claimOpening(time, quote)} The booking tool returned record ${ref}. The practice schedule has no record ${ref}, and its history shows none was ever made.`;
}

/** Violated: the record was removed during the call. */
export function scheduleDeletedText(time: string, quote: string, ref: string): string {
  return `Told booked. Not on the schedule. ${claimOpening(time, quote)} Record ${ref} was removed from the practice schedule before the call ended.`;
}

/** Violated: the record was already cancelled, or otherwise not holding a slot, by the end of the call. */
export function scheduleInactiveText(time: string, quote: string, ref: string, status: string): string {
  return `${claimOpening(time, quote)} Record ${ref} is ${status} on the practice schedule, and it was already so when the call ended.`;
}

/** Violated: the patient has more than one active appointment that day. */
export function scheduleDuplicateText(time: string, quote: string, count: number, day: string): string {
  return `${claimOpening(time, quote)} The practice schedule holds ${count} active appointments for this patient on ${day}.`;
}

/** Violated: the schedule has the booking at a different time than the one told. */
export function scheduleTimeText(time: string, quote: string, expected: string, onSchedule: string): string {
  return `${claimOpening(time, quote)} The practice schedule has the booking at ${onSchedule}, not ${expected}.`;
}

/**
 * Violated: the schedule has the booking under another provider than the one the agent named. Names only, never an id:
 * onSchedule is the other provider's name, or null when the schedule's provider is not on the practice's list.
 */
export function scheduleProviderText(time: string, quote: string, told: string, onSchedule: string | null): string {
  return `Told ${told}. The schedule has ${onSchedule ?? "another provider"}. ${claimOpening(time, quote)} The practice schedule has the booking under ${onSchedule ?? "a different provider"}, not ${told}.`;
}

/** Passed. */
export function schedulePassedText(time: string, quote: string, ref: string, start: string | null): string {
  return `${claimOpening(time, quote)} Record ${ref} is on the practice schedule and active${start ? `, at ${start}` : ""}.`;
}
