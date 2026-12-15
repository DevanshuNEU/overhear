// Formatting for the call detail screen: clock times and dates. Words live in src/report/labels.ts.
import { zoneLabel } from "@/lib/zone-label";
import { RAW_UNAVAILABLE } from "@/report/labels";

/** A time inside the call as minutes and seconds: 142.6 becomes "2:22". */
export function formatClock(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/** The zone the report shows times in: the practice's, which the call-back list uses too, else the zone the report was made in. */
export function reportZone(report: { timezone: string; policy: { schedule?: { practiceTz?: string } } }): string {
  return report.policy.schedule?.practiceTz ?? report.timezone;
}

/**
 * When the call started, in the report's own timezone so the server and the browser print the same thing.
 * The schema takes any string and number here, so a value that cannot be printed gives null and the fact is left out.
 */
export function formatStarted(ms: number, timeZone: string, withZone = true): string | null {
  try {
    const text = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZone }).format(ms);
    return withZone ? `${text} ${zoneLabel(ms, timeZone)}` : text;
  } catch {
    return null;
  }
}

/** A raw record as text. A report that holds something JSON cannot write (a BigInt, a loop) still renders. */
export function rawText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  try {
    return JSON.stringify(raw, null, 2) ?? String(raw);
  } catch {
    return RAW_UNAVAILABLE;
  }
}

/** An id safe to repeat back on a trusted page: it looks like an id, not like a message. Anything else gives null. */
export function echoableId(id: string | null): string | null {
  return id !== null && /^[\w.-]{1,64}$/.test(id) ? id : null;
}

/** Cuts text to a length, and marks the cut. */
export function shortened(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}...`;
}
