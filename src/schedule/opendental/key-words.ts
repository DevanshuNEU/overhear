// Every sentence /api/schedule-keys says, and the screen shows as it is. Fixed text: no answer holds a key, a part of one,
// or anything Open Dental said. Pure data, so the connect screen can import it.

export type ScheduleKeysResult = "saved" | "bad_request" | "refused" | "unreachable" | "unknown" | "rate_limited" | "store_failed" | "file_unreadable" | "removing";

export const SCHEDULE_KEYS_MESSAGE: Record<ScheduleKeysResult, string> = {
  saved: "Saved. Open Dental accepted the keys.",
  bad_request: "Paste both the developer key and the customer key.",
  refused: "Open Dental refused the keys. Copy both again and check the customer key is turned on in this office's Open Dental API setup.",
  unreachable: "Open Dental's office server isn't reachable. Check that the eConnector is running on the office computer, then try again.",
  unknown: "Couldn't check the keys. Try again.",
  rate_limited: "That was tried too many times. Wait a minute, then try again.",
  store_failed: "Couldn't save the keys on this computer.",
  removing: "Everything Overhear saved is being removed. Wait for it to finish, then save the keys again.",
  file_unreadable: "The saved keys can't be read. Save them again.",
};
