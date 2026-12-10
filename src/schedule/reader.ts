// What anything that reads a practice schedule must offer. The Open Dental reader is the first one.
import type { DayListing, HistoryRead, ScheduleRead, ScheduleSource } from "./types";

export interface ScheduleReader {
  source: ScheduleSource;
  /** One appointment by its number. Never throws for a failed read: the outcome says what happened. */
  readById(ref: string, signal?: AbortSignal): Promise<ScheduleRead>;
  /** Every appointment on one day, "yyyy-MM-dd". */
  listDay(date: string, signal?: AbortSignal): Promise<DayListing>;
  /** What the system's history shows for one appointment, when it keeps one. Never throws for a failed read. */
  readHistory?(ref: string, signal?: AbortSignal): Promise<HistoryRead>;
}
