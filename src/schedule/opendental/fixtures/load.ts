// Raw Open Dental responses from the public test database, bodies verbatim in the .json files next to this one (a
// fictional test patient). Tests read them from here so none needs the network.
import fs from "node:fs";
import path from "node:path";

/** Each fixture: the HTTP status Open Dental answered with, and the body text exactly as received. */
export const FIXTURE_STATUS = {
  "appointment-broken": 200,
  "appointment-no-offset": 200,
  history: 200,
  "range-broken": 200,
  "missing-404": 404,
  "bad-format-400": 400,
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
