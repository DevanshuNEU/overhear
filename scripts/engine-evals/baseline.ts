// The file side of the engine baseline: the full output the engine gives for every case, kept on disk so a later
// change can prove today's reports are byte-identical. Used by scripts/engine-baseline.ts and baseline.test.ts.
//
// A case runs exactly as the eval runs it (outcomeOf in src/engine/eval/run.ts): the same engine, the case's own
// time zone (UTC when it names none) and the fixed demo agent id, so the policy and preset each case gets do not
// depend on the machine. The engine reads no clock, so nothing here is time dependent.
import fs from "node:fs";
import path from "node:path";
import type { EvalCase } from "@/engine/eval/case";
import { engine } from "@/engine/eval/engine";
import { outcomeOf } from "@/engine/eval/run";
import { REPO_ROOT } from "./io";

export const BASELINE_DIR = "eval/engine/baseline";

/** The value with every object's keys in sorted order, so the text does not depend on how the engine built it. */
export function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, sortKeys(v)]),
    );
  }
  return value;
}

/**
 * What the engine gives for a case: the full report when it returned one, else the outcome itself (an error or
 * no_content), so a case that does not make a report is still locked.
 */
export function baselineOf(c: EvalCase): unknown {
  const out = outcomeOf(c, engine);
  return out.kind === "report" ? out.report : out;
}

/** The baseline file's text: sorted keys, 2-space indent, trailing newline. */
export function baselineText(c: EvalCase): string {
  return `${JSON.stringify(sortKeys(baselineOf(c)), null, 2)}\n`;
}

export function baselinePath(id: string, root = REPO_ROOT): string {
  return path.join(root, BASELINE_DIR, `${id}.json`);
}

/** The ids of the .json files in the baseline folder (name without .json), in name order. Other files (such as .DS_Store) are ignored. */
export function baselineIds(root = REPO_ROOT): string[] {
  const dir = path.join(root, BASELINE_DIR);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => f.slice(0, -".json".length));
}

/** The JSON path of the first difference between two values, such as "$.results[1].findings[0]", or null when equal. */
export function firstDifference(a: unknown, b: unknown, at = "$"): string | null {
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if (i >= a.length || i >= b.length) return `${at}[${i}]`;
      const d = firstDifference(a[i], b[i], `${at}[${i}]`);
      if (d !== null) return d;
    }
    return null;
  }
  if (typeof a === "object" && a !== null && typeof b === "object" && b !== null && !Array.isArray(a) && !Array.isArray(b)) {
    const ra = a as Record<string, unknown>;
    const rb = b as Record<string, unknown>;
    for (const k of [...new Set([...Object.keys(ra), ...Object.keys(rb)])].sort()) {
      if (!(k in ra) || !(k in rb)) return `${at}.${k}`;
      const d = firstDifference(ra[k], rb[k], `${at}.${k}`);
      if (d !== null) return d;
    }
    return null;
  }
  return Object.is(a, b) ? null : at;
}
