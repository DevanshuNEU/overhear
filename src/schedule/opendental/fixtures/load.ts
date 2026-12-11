// Raw Open Dental responses from the public test database, bodies verbatim in the .json files next to this one (a
// fictional test patient). Tests read them from here so none needs the network.
import fs from "node:fs";
import path from "node:path";

/**
 * Each fixture: the HTTP status Open Dental answered with, and the body text exactly as received.
 * - appointment-85, history-85, day-2026-12-19: recorded by `npm run od:record` from our own rows, scrubbed.
 * - derived-moved-85: DERIVED from the history row after the move (not a response we received): the appointment as it
 *   stood at 11:20 and still Scheduled. It has no serverDateTime. The recorder writes it.
 * - synthetic-history-deleted-85: SYNTHETIC. history-85 with one more row, copied from its last, whose HistApptAction is
 *   "Deleted" and whose HistDateTStamp is 21:45:10. We have not recorded a removal; the action names come from Open Dental's
 *   documented enum (Created, Changed, Missed, Cancelled, Deleted).
 * - providers-test-database: the SHAPE of GET /providers on the public test database, checked on 2026-12-11: a plain list of four
 *   rows with ProvNum, Abbr, FName, LName and IsHidden. Only those four fields are kept (the live rows also hold personal
 *   fields such as SSN and Birthdate, which must never be stored) and the names are replaced with made-up ones. The recorder
 *   (od-record-fixtures) has no providers request, so this was written by hand.
 * - synthetic-500: SYNTHETIC. We have not seen Open Dental fail with a 500. The body is in the shape it uses for other
 *   errors, a JSON string.
 */
export const FIXTURE_STATUS = {
  "appointment-broken": 200,
  "appointment-no-offset": 200,
  history: 200,
  "range-broken": 200,
  "missing-404": 404,
  "bad-format-400": 400,
  "appointment-85": 200,
  "history-85": 200,
  "day-2026-12-19": 200,
  "derived-moved-85": 200,
  "synthetic-history-deleted-85": 200,
  "synthetic-500": 500,
  "providers-test-database": 200,
} as const;

export type FixtureName = keyof typeof FIXTURE_STATUS;

export function fixtureText(name: FixtureName): string {
  return fs.readFileSync(path.join(__dirname, `${name}.json`), "utf8");
}

export function fixtureJson(name: FixtureName): unknown {
  return JSON.parse(fixtureText(name));
}

/** The Scheduled snapshot of the test row: the "Created" entry in the history. It has no serverDateTime. */
export function scheduledRow(): Record<string, unknown> {
  const rows = fixtureJson("history") as Record<string, unknown>[];
  return rows[0];
}
