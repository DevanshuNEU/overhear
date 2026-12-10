// The scoreboard: a few numbers that show where the build stands, written to eval/scoreboard.md.
// Offline numbers are counted from the repo, so the same files always give the same text (no timestamps).
// Live numbers need keys and the network, so this module never fetches them. They are read from
// eval/scoreboard-live.json, where each value carries the date it was read.
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

export const REPO_ROOT = path.resolve(__dirname, "..", "..");
export const SCOREBOARD_MD = "eval/scoreboard.md";
export const LIVE_JSON = "eval/scoreboard-live.json";
const CASES_DIR = "eval/engine/cases";
const BASELINE_DIR = "eval/engine/baseline";
const SCHEDULE_DIR = "src/schedule";

export const LIVE_KEYS = {
  realCallsIntoOpenDental: "Real calls into Open Dental",
  demoBookingsFound: "Demo bookings read: found",
  demoBookingsNotFound: "Demo bookings read: not found",
  demoBookingsPending: "Demo bookings read: pending",
  reviewedFailedAndWrong: "Reviewed Failed that were wrong",
  coverageOnOurOwnAccount: "Coverage on our own account",
} as const;

export type LiveKey = keyof typeof LIVE_KEYS;

const LiveValue = z.strictObject({
  value: z.union([z.number(), z.string()]).nullable(),
  readOn: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "must be a date such as 2026-12-10")
    .nullable(),
  reason: z.string().nullable(),
});

const LiveSchema = z.strictObject(Object.fromEntries(Object.keys(LIVE_KEYS).map((k) => [k, LiveValue])) as Record<LiveKey, typeof LiveValue>);

export type Live = z.infer<typeof LiveSchema>;

export type Offline = {
  evalCases: number;
  casesWithSchedule: number;
  /** Cases from real calls, or null when the case files record no source. */
  realCases: number | null;
  baselineFiles: number;
  scheduleTestFiles: number;
};

const jsonFiles = (root: string, dir: string): string[] =>
  fs
    .readdirSync(path.join(root, dir))
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => path.join(root, dir, f));

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** True when a case has a schedule: a non-null `schedule` at the top or under `expect`. Read raw, so a schema change cannot break the count. */
function hasSchedule(raw: unknown): boolean {
  if (!isObject(raw)) return false;
  const has = (o: Record<string, unknown>) => o.schedule !== undefined && o.schedule !== null;
  return has(raw) || (isObject(raw.expect) && has(raw.expect));
}

function countTestFiles(dir: string): number {
  if (!fs.existsSync(dir)) return 0;
  return (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => /\.test\.tsx?$/.test(f)).length;
}

/** The numbers counted from the repo. Reads the case files as plain JSON, so it does not depend on the case schema. */
export function offlineNumbers(root = REPO_ROOT): Offline {
  const cases = jsonFiles(root, CASES_DIR).map((f) => JSON.parse(fs.readFileSync(f, "utf8")) as unknown);
  const sources = cases.map((c) => (isObject(c) && typeof c.source === "string" ? c.source : null));
  const tracked = sources.some((s) => s !== null);
  return {
    evalCases: cases.length,
    casesWithSchedule: cases.filter(hasSchedule).length,
    realCases: tracked ? sources.filter((s) => s === "real").length : null,
    baselineFiles: jsonFiles(root, BASELINE_DIR).length,
    scheduleTestFiles: countTestFiles(path.join(root, SCHEDULE_DIR)),
  };
}

/** The committed live numbers. Throws, naming the file, when it is missing or not in the shape. */
export function readLive(root = REPO_ROOT): Live {
  const file = path.join(root, LIVE_JSON);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`${LIVE_JSON} could not be read: ${(err as Error).message}`);
  }
  const parsed = LiveSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`${LIVE_JSON} is not in the right shape: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  for (const [key, v] of Object.entries(parsed.data)) {
    if (v.value !== null && v.readOn === null) throw new Error(`${LIVE_JSON}: ${key} has a value but no readOn date`);
    if (v.value === null && v.reason === null) throw new Error(`${LIVE_JSON}: ${key} has no value and no reason`);
  }
  return parsed.data;
}

/** The scoreboard text. No timestamps: the same inputs always give the same text. */
export function renderScoreboard(offline: Offline, live: Live): string {
  const rows = (pairs: [string, string][]) => pairs.map(([k, v]) => `| ${k} | ${v} |`).join("\n");
  const liveRows = (Object.keys(LIVE_KEYS) as LiveKey[]).map((k): [string, string] => {
    const v = live[k];
    return v.value === null ? [LIVE_KEYS[k], `${v.reason} | not read yet`] : [LIVE_KEYS[k], `${v.value} | ${v.readOn}`];
  });
  return `# Scoreboard

Written by \`npm run scoreboard\`. A test fails when this file differs from a fresh run.

## Offline numbers

Counted from this repo, so they are always current.

| Number | Value |
| --- | --- |
${rows([
  ["Eval cases", String(offline.evalCases)],
  ["Cases with a schedule", String(offline.casesWithSchedule)],
  ["Cases from real calls", offline.realCases === null ? "not tracked yet" : String(offline.realCases)],
  ["Baseline files", String(offline.baselineFiles)],
  ["Test files under src/schedule", String(offline.scheduleTestFiles)],
])}

## Live numbers

These need keys and the network, so the script never fetches them. A person reads them and records each in \`${LIVE_JSON}\` with the date. A value is as old as its date.

| Number | Value | Read on |
| --- | --- | --- |
${liveRows.map(([k, v]) => `| ${k} | ${v} |`).join("\n")}
`;
}

/** A fresh scoreboard from the repo's own files. */
export function freshScoreboard(root = REPO_ROOT): string {
  return renderScoreboard(offlineNumbers(root), readLive(root));
}
