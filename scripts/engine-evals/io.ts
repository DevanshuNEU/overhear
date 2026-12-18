// The file side of the engine eval: read the case files, fingerprint what the report covers, write the report.
// The engine and the runner stay pure; everything that touches the disk is here, used by
// scripts/run-engine-evals.ts and the report freshness test.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { checkCaseSet, formatCase, parseCase, type EvalCase } from "@/engine/eval/case";
import { compactJson } from "@/engine/eval/json";
import { buildEngineReport, renderReportMarkdown, type EngineReport } from "@/engine/eval/report";
import { runEngineEval } from "@/engine/eval/run";
import type { Analyze } from "@/engine/types";

export const REPO_ROOT = path.resolve(__dirname, "..", "..");
export const CASES_DIR = "eval/engine/cases";
/**
 * Where labeled cases of the locked test split live. The per-case tools (the baseline, the per-case tests, the lock) read
 * only CASES_DIR, so a test case never gets a baseline file, a named test or a per-path diff. Only the aggregate runner
 * (freshReport) reads this folder, and only behind the reveal flag.
 */
export const TEST_CASES_DIR = "eval/engine/test-cases";
export const REPORT_JSON = "eval/engine-report.json";
export const REPORT_MD = "eval/engine-report.md";

/** The JSON files directly in a directory, as paths from root, in name order. A missing directory has none. */
function jsonFiles(root: string, dir: string): string[] {
  if (!fs.existsSync(path.join(root, dir))) return [];
  return fs
    .readdirSync(path.join(root, dir))
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => `${dir}/${f}`);
}

/** Reads and checks every case file in a directory. Throws, naming the file, on anything wrong. */
function readCases(root: string, dir: string, split: "dev" | "test"): EvalCase[] {
  return jsonFiles(root, dir).map((rel) => {
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(path.join(root, rel), "utf8"));
    } catch (err) {
      throw new Error(`${rel} is not JSON: ${(err as Error).message}`);
    }
    const c = parseCase(raw, rel);
    const name = path.basename(rel);
    if (name !== `${c.id}.json`) throw new Error(`${rel} holds case ${c.id}; name it ${c.id}.json`);
    const inTest = c.provenance?.split === "test";
    if (split === "test" && !inTest) throw new Error(`${rel} is not a test-split case; ${TEST_CASES_DIR} holds only test-split cases`);
    if (split === "dev" && inTest) throw new Error(`${rel} is a test-split case; move it to ${TEST_CASES_DIR}, where no per-case tool reads it`);
    return c;
  });
}

/** Every case in eval/engine/cases/, in file name order. Never a test-split case. Throws, naming the file, on anything wrong. */
export function loadCases(root = REPO_ROOT): EvalCase[] {
  const cases = readCases(root, CASES_DIR, "dev");
  const problems = checkCaseSet([...cases, ...readCases(root, TEST_CASES_DIR, "test")]);
  if (problems.length > 0) throw new Error(`the eval cases do not fit together:\n${problems.join("\n")}`);
  return cases;
}

/** The locked test split's cases. Only the aggregate runner calls this, and only to reveal. */
export function loadTestCases(root = REPO_ROOT): EvalCase[] {
  return readCases(root, TEST_CASES_DIR, "test");
}

/**
 * The files whose content the report depends on, as sorted paths from root: the case files, the engine's own
 * sources (not tests, testing/ or fixtures/) and the report schema the runner validates against.
 */
export function inputFiles(root = REPO_ROOT): string[] {
  const engine = (fs.readdirSync(path.join(root, "src/engine"), { recursive: true }) as string[])
    .map((f) => f.split(path.sep).join("/"))
    .filter((f) => /\.(tsx?|json)$/.test(f) && !/\.test\.tsx?$/.test(f) && !/^(testing|fixtures)\//.test(f))
    .map((f) => `src/engine/${f}`);
  return [...jsonFiles(root, CASES_DIR), ...jsonFiles(root, TEST_CASES_DIR), ...engine, "src/report/schema.ts"].sort();
}

/** A sha256 over every input file's path and content, line endings normalized. Changes when any input does. */
export function fingerprint(root = REPO_ROOT): string {
  const hash = crypto.createHash("sha256");
  for (const rel of inputFiles(root)) {
    hash.update(`${rel}\0${fs.readFileSync(path.join(root, rel), "utf8").replace(/\r\n/g, "\n")}\0`);
  }
  return hash.digest("hex");
}

/**
 * A fresh run of every case through the engine, as the report object and the two files' text. The locked test split is
 * not run unless reveal is true: without it the engine never sees those cases and the report says only how many there are.
 */
export function freshReport(analyze: Analyze, engineLabel: string, root = REPO_ROOT, reveal = false): { report: EngineReport; json: string; md: string } {
  const test = loadTestCases(root);
  const results = runEngineEval([...loadCases(root), ...(reveal ? test : [])], analyze);
  const report = buildEngineReport(results, { engine: engineLabel, fingerprint: fingerprint(root) }, { lockedTestCases: reveal ? undefined : test.length });
  return { report, json: compactJson(report), md: renderReportMarkdown(report) };
}

/** Writes one case to eval/engine/cases/<id>.json. */
export function writeCase(c: EvalCase, root = REPO_ROOT): void {
  fs.mkdirSync(path.join(root, CASES_DIR), { recursive: true });
  fs.writeFileSync(path.join(root, CASES_DIR, `${c.id}.json`), formatCase(c));
}

/** Where the labels file's SHA-256 is recorded, and where each reveal of the test split is logged. */
export const LABELS_HASH_FILE = "eval/external/tau2/labels.sha256";
export const REVEAL_LOG = "eval/test-reveals.log";

/**
 * Throws unless a reveal of the test split is allowed: the labels file's SHA-256 is recorded (so the labels were locked
 * before the engine was run on them) and a reason is given.
 */
export function checkReveal(root: string, reason: string | undefined): void {
  if (!fs.existsSync(path.join(root, LABELS_HASH_FILE))) throw new Error(`Refusing to reveal the test split: ${LABELS_HASH_FILE} does not exist. Record the labels file's SHA-256 there first (docs/evals.md).`);
  if (reason === undefined || reason.trim() === "") throw new Error('Refusing to reveal the test split without a reason: pass --reason "<why>".');
}

/** Appends one line to the reveal log: the date, the engine fingerprint and the reason. */
export function logReveal(root: string, fingerprintHash: string, reason: string, now = new Date()): void {
  const line = `${now.toISOString().slice(0, 10)} engine ${fingerprintHash.slice(0, 12)} ${reason.replace(/\s+/g, " ").trim()}\n`;
  fs.appendFileSync(path.join(root, REVEAL_LOG), line);
}
