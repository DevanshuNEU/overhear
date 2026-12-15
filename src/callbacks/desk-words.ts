// What the row actions on the "Patients to call back" list say. No accounts exist yet, so nothing names a person who called:
// "You're calling", "Left a message at 8:05 AM ET". No dashes of any width.
import { zoneLabel } from "@/lib/zone-label";

export const DESK_WORDS = {
  call: "I'll call",
  callAgain: "I'll call again",
  youCalling: "You're calling",
  rebooked: "Rebooked",
  leftMessage: "Left a message",
  couldntReach: "Couldn't reach",
  handBack: "Hand back",
  alreadyOn: "Already on the schedule",
  vendor: "Copy link for your vendor",
  linkCopied: "Link copied",
  /** On a copy on the clinic's computer a link would not open for anyone else, so the button copies the Retell call id. */
  local: {
    vendor: "Copy call id",
    copied: "Call id copied",
    hint: "Your vendor can find this call in Retell by its id.",
    copyFailed: "Couldn't copy the id. Select it below and copy it by hand.",
    field: "Retell call id",
    noteSent: (time: string) => `Call id copied for your vendor at ${time}.`,
    doneSent: "Call id copied for your vendor.",
  },
  copyFailed: "Couldn't copy the link. Select it below and copy it by hand.",
  linkField: "Link to the report",
  handBackHint: "Let someone else take this call.",
  confirmAlready: "Mark as already on the schedule? This closes the row.",
  confirmRebooked: "Mark as rebooked? This closes the row.",
  /** Rows about a promise that is not a booking (a transfer that never happened): there is no schedule, so the desk marks them handled. */
  handled: "Handled",
  confirmHandled: "Mark as handled? This closes the row.",
  confirm: "Confirm",
  cancel: "Cancel",
  undo: "Undo",
  saveFailed: "That didn't save. It shows here, but it won't be here after you reload.",
  checkAgain: "Check again",
  reopen: "Reopen",
  doneToday: "Done today",
  words: {
    summary: "Suggested words",
    answer: "If they answer",
    voicemail: "If it goes to voicemail",
    /** Generic, and never a time: the person calling picks one with the patient. */
    answerText: (name: string | undefined) =>
      `Hi, may I speak with ${name ?? "the patient"}? I'm calling from the clinic about the visit you asked for on the phone. I want to make sure it's on our schedule. Do you have a minute to go over times?`,
    voicemailText: "Hi, this is the clinic. Please call us back when you have a moment. Thank you.",
  },
  notes: {
    leftMessage: (time: string) => `Left a message at ${time}.`,
    couldntReach: (first: string | undefined, time: string) => `Couldn't reach ${first ?? "them"} at ${time}.`,
    sentToVendor: (time: string) => `Link copied for your vendor at ${time}.`,
  },
  done: {
    rebooked: "Rebooked.",
    /** An own demo call: Overhear is reading the schedule for the new visit. */
    checking: "Checking the schedule. Overhear closes this row when the new visit shows up.",
    sampleNoRecheck: "On a sample, Overhear doesn't re-read the schedule.",
    found: (visit: string) => `Found on the schedule: ${visit}.`,
    notYet: "Not on the schedule yet.",
    readFailed: "Couldn't check the schedule. Try again.",
    notConnected: "Open Dental isn't connected here, so check it in Open Dental.",
    cantCheck: "Overhear can't tell which patient this booking was for, so check it in Open Dental.",

    falseAlarm: "Marked already on the schedule.",
    handled: "Marked as handled.",
    sentToVendor: "Link copied for your vendor.",
  },
  announce: {
    claimed: (who: string) => `You're calling ${who}.`,
    handedBack: (who: string) => `Handed back ${who}.`,
    closed: (who: string) => `${who} moved to Done today.`,
    found: (who: string, visit: string) => `${who} is on the schedule: ${visit}.`,
    reopened: (who: string) => `${who} is back on the list.`,
  },
} as const;

/** "8:05 AM ET" in the browser's own zone, named: the front desk's clock. */
export function clockWords(ms: number): string {
  return `${new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" }).format(ms)} ${zoneLabel(ms)}`;
}
