// The logic behind `npm run od:record`: pick out our own rows from Open Dental's shared test database and scrub them.
// It reads through the reader's client (GET only) and returns file contents. It never writes a file itself.
//
// The test database is shared with other developers. A row is ours only when its Note STARTS with the tag below. Every
// other row is dropped before anything is returned, so nothing from another developer can reach a fixture.
import type { OpenDentalReader } from "./client";

export const OUR_TAG = "overhear-demo:";

type Row = Record<string, unknown>;

const isRow = (v: unknown): v is Row => typeof v === "object" && v !== null && !Array.isArray(v);

/** Ours means the Note starts with the tag. A tag in the middle of a Note is someone else's text. */
export function isOurs(row: unknown): boolean {
  return isRow(row) && typeof row.Note === "string" && row.Note.startsWith(OUR_TAG);
}

/** Text fields that hold a fixed vocabulary or a layout code, so they say nothing about a person. Anything else is blanked. */
const KEEP_TEXT = new Set([
  "AptStatus", "confirmed", "TimeLocked", "IsNewPatient", "IsHygiene", "IsMirrored", "Priority",
  "Pattern", "PatternSecondary", "HistApptAction", "ApptSource", "provAbbr",
]);
const TIME_TEXT = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}( [+-]\d{2}:\d{2})?$/;
const OUR_NOTE = /^overhear-demo:[A-Za-z0-9_-]*/;

/**
 * Keeps our tag, the numbers, the statuses and the times as they are. Blanks every other text field, so free text a
 * person typed (a procedure description, a status note) never lands in the repo. Returns null for a row that is not ours.
 */
export function scrubRow(row: unknown): Row | null {
  if (!isRow(row) || !isOurs(row)) return null;
  const out: Row = {};
  for (const [key, value] of Object.entries(row)) {
    if (typeof value !== "string") out[key] = value;
    else if (key === "Note") out[key] = OUR_NOTE.exec(value)?.[0] ?? "";
    else out[key] = KEEP_TEXT.has(key) || TIME_TEXT.test(value) ? value : "";
  }
  return out;
}

const ours = (rows: unknown): Row[] => (Array.isArray(rows) ? rows : []).map(scrubRow).filter((r): r is Row => r !== null);

const HIST_ONLY = ["HistApptNum", "HistUserNum", "HistDateTStamp", "HistApptAction", "ApptSource"];

/**
 * The appointment as it stood after the first edit that moved its time, taken from the history row. DERIVED, not a
 * response we received: the history row minus the history-only fields, so it has no serverDateTime. Null if the time
 * never moved.
 */
export function deriveMoved(history: Row[]): Row | null {
  for (let i = 1; i < history.length; i++) {
    if (history[i].HistApptAction === "Changed" && history[i].AptDateTime !== history[i - 1].AptDateTime) {
      return Object.fromEntries(Object.entries(history[i]).filter(([k]) => !HIST_ONLY.includes(k)));
    }
  }
  return null;
}

export type RecordRequest = { aptNums?: string[]; range?: { start: string; end: string } };
export type RecordedFile = { name: string; json: unknown };
export type RecordResult = { files: RecordedFile[]; notes: string[] };

/**
 * Reads what was asked for, keeps only our rows, scrubs them and names the files. Names are stable: they depend on the
 * AptNum or the dates only. Anything that could not be read or is not ours is listed in `notes` and writes nothing.
 */
export async function recordFixtures(reader: OpenDentalReader, request: RecordRequest): Promise<RecordResult> {
  const files: RecordedFile[] = [];
  const notes: string[] = [];
  const aptNums = new Set(request.aptNums ?? []);

  if (request.range) {
    const { start, end } = request.range;
    const listing = await reader.readRaw({ kind: "range", start, end });
    if (listing.outcome === "ok") {
      const mine = ours(listing.json);
      const total = Array.isArray(listing.json) ? listing.json.length : 0;
      notes.push(`${start} to ${end}: ${total} row(s) listed, ${mine.length} ours, ${total - mine.length} dropped.`);
      for (const row of mine) aptNums.add(String(row.AptNum));
      if (mine.length > 0) files.push({ name: start === end ? `day-${start}` : `range-${start}-to-${end}`, json: mine });
    } else {
      notes.push(`${start} to ${end}: could not list (${listing.outcome === "absent" ? "absent" : listing.reason}).`);
    }
  }

  for (const aptNum of [...aptNums].sort((a, b) => Number(a) - Number(b))) {
    const one = await reader.readRaw({ kind: "appointment", aptNum });
    if (one.outcome !== "ok") {
      notes.push(`AptNum ${aptNum}: ${one.outcome === "absent" ? "not found" : `could not read (${one.reason})`}, skipped.`);
      continue;
    }
    const row = scrubRow(one.json);
    if (row === null) {
      notes.push(`AptNum ${aptNum}: not ours (its Note does not start with ${OUR_TAG}), dropped.`);
      continue;
    }
    files.push({ name: `appointment-${aptNum}`, json: row });
    const hist = await reader.readRaw({ kind: "history", aptNum });
    if (hist.outcome !== "ok") {
      notes.push(`AptNum ${aptNum}: history ${hist.outcome === "absent" ? "not found" : `could not read (${hist.reason})`}, skipped.`);
      continue;
    }
    const history = ours(hist.json);
    files.push({ name: `history-${aptNum}`, json: history });
    const moved = deriveMoved(history);
    if (moved !== null) files.push({ name: `derived-moved-${aptNum}`, json: moved });
  }
  return { files, notes };
}

/** True when two recordings differ only in serverDateTime, the clock of the moment we asked. Rerunning then changes no file. */
export function sameButClock(a: unknown, b: unknown): boolean {
  const strip = (v: unknown): unknown => (Array.isArray(v) ? v.map(strip) : isRow(v) ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== "serverDateTime")) : v);
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
}
