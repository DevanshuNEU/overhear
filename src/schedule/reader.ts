// What anything that reads a practice schedule must offer. The Open Dental reader is the first one.
import type { DayListing, HistoryRead, ProvidersRead, ScheduleRead, ScheduleSource } from "./types";

export interface ScheduleReader {
  source: ScheduleSource;
  /** One appointment by its number. Never throws for a failed read: the outcome says what happened. */
  readById(ref: string, signal?: AbortSignal): Promise<ScheduleRead>;
  /** Every appointment on one day, "yyyy-MM-dd". */
  listDay(date: string, signal?: AbortSignal): Promise<DayListing>;
  /** Every appointment from one day to another, both "yyyy-MM-dd" and inclusive, with the same failure rules as listDay. With `patNum`, only that patient's. */
  listRange?(start: string, end: string, signal?: AbortSignal, patNum?: string): Promise<DayListing>;
  /** What the system's history shows for one appointment, when it keeps one. Never throws for a failed read. */
  readHistory?(ref: string, signal?: AbortSignal): Promise<HistoryRead>;
  /** The practice's providers, with the names a caller could hear for each, when the system lists them. Never throws for a failed read. */
  readProviders?(signal?: AbortSignal): Promise<ProvidersRead>;
}
