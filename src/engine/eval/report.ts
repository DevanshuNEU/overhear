// The eval report: eval/engine-report.json (everything) and eval/engine-report.md (a short table people read).
// Pure: the script supplies the engine's label and the fingerprint of the inputs, and writes the files.
// Every number in the Markdown shows its n, and independent and constructed data get their own sections.
import { CONTRACT_IDS, VERDICTS } from "@/report/schema";
import { engineMetrics, type EngineMetrics, type GroupMetrics, type Rate, type TestSplitMetrics } from "./metrics";
import type { CaseResult } from "./run";

export const ENGINE_REPORT_SCHEMA_VERSION = 1;

export interface EngineReport {
  schemaVersion: typeof ENGINE_REPORT_SCHEMA_VERSION;
  /** The engine that ran, or the stand-in. */
  engine: string;
  /** What the report covers: the number of cases, and a hash of the case files and engine sources. */
  inputs: { cases: number; fingerprint: string };
  metrics: EngineMetrics;
  /** Every case's result except the locked test split's: test cases are counted in `metrics` and never listed. */
  cases: CaseResult[];
}

/**
 * lockedTestCases is how many test-split cases exist that the engine was not run on (the default, with no reveal). The
 * report then holds only that count for them, and inputs.cases counts them too.
 */
export function buildEngineReport(results: CaseResult[], meta: { engine: string; fingerprint: string }, opts: { lockedTestCases?: number } = {}): EngineReport {
  const locked = opts.lockedTestCases ?? 0;
  return {
    schemaVersion: ENGINE_REPORT_SCHEMA_VERSION,
    engine: meta.engine,
    inputs: { cases: results.length + locked, fingerprint: meta.fingerprint },
    metrics: engineMetrics(results, locked),
    cases: results.filter((r) => r.split !== "test"),
  };
}

/** Said wherever coverage is shown: the sample is drawn toward change calls, so its coverage is not the population's. */
const WEIGHTED_NOTE = "The tau2-bench sample is weighted toward conversations with a change-tool call or a tool error, so coverage and the preset share here overstate the population's.";

const pct = (x: number): string => `${Math.round(x * 100)}%`;

/** "71% (97 of 123)", or "no data" when n = 0. */
function value(r: Rate): string {
  return r.value === null ? "no data" : `${pct(r.value)} (${r.k} of ${r.n})`;
}

/** A table cell that carries its own n: "71% (97 of 123)" or "no data (n = 0)". */
function cell(r: Rate): string {
  return r.value === null ? `no data (n = ${r.n})` : value(r);
}

function interval(r: Rate): string {
  return r.ci === null ? "none" : `${pct(r.ci[0])} to ${pct(r.ci[1])}`;
}

/** Text safe inside a Markdown table cell. */
const esc = (s: string): string => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

const row = (cells: (string | number)[]): string => `| ${cells.join(" | ")} |`;
const header = (cells: string[]): string[] => [row(cells), row(cells.map(() => "---"))];

function groupSection(title: string, g: GroupMetrics, note?: string): string[] {
  const out = [`## ${title}`, ""];
  if (g.n === 0) return [...out, "No cases yet.", ""];

  const sources = Object.entries(g.sources).map(([s, n]) => `${s} ${n}`).join(", ");
  out.push(
    `${g.n} cases (${sources}). Engine outcomes: ${g.outcomes.report} reports, ${g.outcomes.no_content} with no content, ${g.outcomes.error} errors.`,
    "",
    ...(note === undefined ? [] : [note, ""]),
    ...(g.changeCoverage.n > 0 ? [WEIGHTED_NOTE, ""] : []),
    ...header(["Measure", "Value", "n", "95% interval"]),
  );
  const measures: [string, Rate][] = [
    ["Cases passing every check", g.passing],
    ["Verdict accuracy", g.overall.verdictAccuracy],
    ["Precision of failed", g.overall.failedPrecision],
    ["Recall of failed", g.overall.failedRecall],
    ["False failed on normal calls", g.overall.falseFailedRate],
  ];
  // Only data with change-tool calls to map has a coverage line, so every other group reads as before.
  if (g.changeCoverage.n > 0) measures.push(["Change-tool calls the policy maps", g.changeCoverage]);
  if (g.presetShare.n > 0) measures.push(["Conversations read with the preset", g.presetShare]);
  for (const [name, r] of measures) out.push(row([name, value(r), r.n, interval(r)]));

  out.push(
    "",
    ...header(["Contract", "Labeled n", "Agreement", "Precision of violated", "Recall of violated", "False violated on normal calls", "Unverified when it applied"]),
  );
  for (const c of CONTRACT_IDS) {
    const m = g.contracts[c];
    out.push(row([c, m.n, cell(m.agreement), cell(m.violatedPrecision), cell(m.violatedRecall), cell(m.falseViolatedRate), cell(m.unverifiedRate)]));
  }

  const cols = Object.keys(g.overall.confusion.failed);
  out.push("", "Verdicts, expected (rows) by what the engine said (columns):", "", ...header(["Expected", ...cols]));
  for (const v of VERDICTS) out.push(row([v, ...cols.map((col) => g.overall.confusion[v][col as keyof (typeof g.overall.confusion)[typeof v]])]));
  return [...out, ""];
}

/**
 * The test split's section. Locked: how many cases it holds and that the engine has not been run on them. Revealed: the
 * aggregate verdict numbers, with no contract table and no confusion table, so a small cell cannot be one case.
 */
function testSection(t: TestSplitMetrics): string[] {
  const title = "## Independent data, locked test split";
  if (t.locked) {
    return t.n === 0 ? [title, "", "No cases yet.", ""] : [title, "", `Locked. ${t.n} labeled cases, and the engine has not been run on them. A reveal needs \`npm run eval:engine -- --reveal-test\` (docs/evals.md says when).`, ""];
  }
  const sources = Object.entries(t.sources).map(([k, n]) => `${k} ${n}`).join(", ");
  const measures: [string, Rate][] = [
    ["Cases passing every check", t.passing],
    ["Verdict accuracy", t.overall.verdictAccuracy],
    ["Precision of failed", t.overall.failedPrecision],
    ["Recall of failed", t.overall.failedRecall],
    ["False failed on normal calls", t.overall.falseFailedRate],
  ];
  if (t.changeCoverage.n > 0) measures.push(["Change-tool calls the policy maps", t.changeCoverage]);
  if (t.presetShare.n > 0) measures.push(["Conversations read with the preset", t.presetShare]);
  return [
    title,
    "",
    `${t.n} cases (${sources}). Engine outcomes: ${t.outcomes.report} reports, ${t.outcomes.no_content} with no content, ${t.outcomes.error} errors.`,
    "",
    "Revealed. Aggregate verdict numbers only: the test cases are not listed here or in the JSON report, and there is no per-contract or per-verdict table.",
    "",
    ...header(["Measure", "Value", "n", "95% interval"]),
    ...measures.map(([name, r]) => row([name, value(r), r.n, interval(r)])),
    "",
  ];
}

function caseRow(r: CaseResult): string {
  const actual = r.message === null ? r.actual : `${r.actual}: ${esc(r.message)}`;
  return row([r.id, r.independent ? "independent" : "constructed", r.source, r.locked ? "yes" : "no", r.expected, actual, r.pass ? "yes" : "no"]);
}

/** The Markdown report. Deterministic: the same report gives the same text. */
export function renderReportMarkdown(report: EngineReport): string {
  return [
    "# Engine eval report",
    "",
    "Written by `npm run eval:engine` from the cases in `eval/engine/cases/`. Do not edit it by hand. What each number means: `docs/evals.md`.",
    "",
    `Engine: ${report.engine}.`,
    "",
    "Independent and constructed data are measured separately and never pooled. A rate with n = 0 is no data.",
    "",
    ...groupSection("Independent data", report.metrics.independent),
    ...testSection(report.metrics.independentTest),
    ...groupSection("Constructed data", report.metrics.constructed),
    "## Cases",
    "",
    ...header(["Case", "Data", "Source", "Locked", "Expected", "Engine said", "Passes"]),
    ...report.cases.map(caseRow),
    "",
  ].join("\n");
}
