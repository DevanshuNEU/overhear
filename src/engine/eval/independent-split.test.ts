// @vitest-environment node
// The locked test split in the report: independent data is measured as dev and test, and test shows aggregate numbers
// only. Every case here is a tiny synthetic tau2-bench simulation with a made-up label, built in this file. No real
// conversation and no real label is involved.
import { describe, expect, it } from "vitest";
import { analyzeRecord } from "../analyze";
import { parseCase, type CaseSplit, type EvalCase } from "./case";
import { engineMetrics } from "./metrics";
import { buildEngineReport, renderReportMarkdown } from "./report";
import { runCase, runEngineEval } from "./run";

type Raw = Record<string, unknown>;

const turn = (role: string, content: string): Raw => ({ role, content, tool_calls: null });
const call = (id: string, name: string, args: Raw): Raw => ({ role: "assistant", content: null, tool_calls: [{ id, name, arguments: args, requestor: "assistant" }] });
const answer = (id: string, content: string, error = false): Raw => ({ role: "tool", id, content, requestor: "assistant", error });

/** A retail run that cancels an order: mapped. */
const cancelRun = (id: string): Raw[] => [
  turn("user", "Cancel my order, I am a@example.com."),
  call(`${id}-a`, "find_user_id_by_email", { email: "a@example.com" }),
  answer(`${id}-a`, "user_1"),
  call(`${id}-b`, "cancel_pending_order", { order_id: "#W1", reason: "no longer needed" }),
  answer(`${id}-b`, '{"order_id": "#W1", "status": "cancelled"}'),
  turn("assistant", "Your order #W1 is cancelled."),
];

/** A run that sends a certificate and cancels nothing: send_certificate is a write tool the presets leave unmapped. */
const certificateRun = (id: string): Raw[] => [
  turn("user", "Send me a certificate."),
  call(`${id}-a`, "send_certificate", { order_id: "#W2" }),
  answer(`${id}-a`, '{"order_id": "#W2", "status": "sent"}'),
  turn("assistant", "Your certificate is sent."),
];

function makeCase(id: string, split: CaseSplit, messages: Raw[], verdict: EvalCase["expect"]["verdict"]): EvalCase {
  return parseCase({
    schemaVersion: 1,
    id,
    source: "external",
    independent: true,
    platform: "tau2",
    locked: false,
    label: { by: "test", at: "2026-12-17" },
    provenance: { repo: "sierra-research/tau2-bench", commit: "baea2cf780a4318cbd0385ce2dbd345b658968b0", file: "synthetic.json", simulationId: id, license: "MIT", domain: "retail", split },
    expect: { verdict },
    record: { id, task_id: "1", termination_reason: "user_stop", messages },
  });
}

const constructed: EvalCase = parseCase({
  schemaVersion: 1,
  id: "built-by-us",
  source: "real",
  independent: false,
  platform: "retell",
  locked: false,
  label: { by: "test", at: "2026-12-17" },
  expect: { verdict: "passed" },
  record: { call_id: "built-by-us" },
});

const cases = [
  makeCase("dev-one", "dev", cancelRun("d1"), "passed"),
  makeCase("dev-two", "dev", certificateRun("d2"), "passed"),
  makeCase("test-one", "test", cancelRun("t1"), "passed"),
  makeCase("test-two", "test", certificateRun("t2"), "needs_review"),
  makeCase("test-three", "test", cancelRun("t3"), "failed"),
  constructed,
];
const results = runEngineEval(cases, analyzeRecord);
const report = buildEngineReport(results, { engine: "analyzeRecord", fingerprint: "abc" });
const md = renderReportMarkdown(report);
// The default run: the engine is never given the test cases, and the report holds only their count.
const lockedReport = buildEngineReport(runEngineEval(cases.filter((c) => c.provenance?.split !== "test"), analyzeRecord), { engine: "analyzeRecord", fingerprint: "abc" }, { lockedTestCases: 3 });
const lockedMd = renderReportMarkdown(lockedReport);

describe("independent dev and test", () => {
  it("measures them in separate groups, and neither with the constructed data", () => {
    expect(report.metrics.independent.n).toBe(2);
    expect(report.metrics.independentTest).toMatchObject({ locked: false, n: 3 });
    expect(report.metrics.constructed.n).toBe(1);
  });

  it("puts every independent case with no split in the dev group, so a case never drops out of the report", () => {
    const r = runCase(cases[0], analyzeRecord);
    const { split, ...noSplit } = r;
    void split;
    expect(engineMetrics([noSplit, results[1]]).independent.n).toBe(2);
  });

  it("carries the split on a case's result", () => {
    expect(results.map((r) => r.split)).toEqual(["dev", "dev", "test", "test", "test", undefined]);
  });
});

describe("the test split is aggregate only", () => {
  it("is left out of the JSON report's case list, though counted in its inputs and its metrics", () => {
    expect(report.inputs.cases).toBe(6);
    expect(report.cases.map((c) => c.id)).toEqual(["dev-one", "dev-two", "built-by-us"]);
  });

  it("has no test case id anywhere in the JSON report or the Markdown report", () => {
    for (const id of ["test-one", "test-two", "test-three"]) {
      expect(JSON.stringify(report)).not.toContain(id);
      expect(md).not.toContain(id);
    }
  });

  it("lists the dev cases and shows the test section with aggregate numbers", () => {
    expect(md).toContain("| dev-one |");
    expect(md).toContain("## Independent data, locked test split");
    const test = md.slice(md.indexOf("## Independent data, locked test split"), md.indexOf("## Constructed data"));
    expect(test).toContain("3 cases (real 0, mutation 0, external 3, generated 0)");
    expect(test).toContain("Verdict accuracy");
    expect(test).not.toContain("| test-");
  });

  it("is revealed with aggregate verdict numbers only: no per-contract table and no confusion table, in either report", () => {
    const test = md.slice(md.indexOf("## Independent data, locked test split"), md.indexOf("## Constructed data"));
    expect(test).not.toContain("Contract");
    expect(test).not.toContain("Verdicts, expected");
    const t = report.metrics.independentTest;
    expect(Object.keys(t)).not.toContain("contracts");
    expect(t.locked === false && Object.keys(t.overall)).toEqual(["verdictAccuracy", "failedPrecision", "failedRecall", "falseFailedRate"]);
  });

  it("is locked by default: the report holds only the count, and the test cases were never run", () => {
    expect(lockedReport.metrics.independentTest).toEqual({ locked: true, n: 3 });
    expect(lockedReport.inputs.cases).toBe(6);
    expect(lockedMd).toMatch(/## Independent data, locked test split\n\nLocked\. 3 labeled cases, and the engine has not been run on them/);
    for (const id of ["test-one", "test-two", "test-three"]) expect(JSON.stringify(lockedReport) + lockedMd).not.toContain(id);
  });

  it("says so when the test split is empty", () => {
    const out = renderReportMarkdown(buildEngineReport(runEngineEval([cases[0]], analyzeRecord), { engine: "analyzeRecord", fingerprint: "abc" }));
    expect(out).toMatch(/## Independent data, locked test split\n\nNo cases yet\./);
  });
});

describe("change-tool coverage", () => {
  it("counts the change-tool calls the policy maps to a kind, per case and per group", () => {
    expect(results[0].changeCalls).toEqual({ total: 1, mapped: 1 });
    expect(results[1].changeCalls).toEqual({ total: 1, mapped: 0 });
    expect(report.metrics.independent.changeCoverage).toMatchObject({ k: 1, n: 2 });
    expect(report.metrics.independentTest).toMatchObject({ changeCoverage: { k: 2, n: 3 } });
  });

  it("is no data for a group with no change-tool call, and absent from a case that is not tau2", () => {
    expect(report.metrics.constructed.changeCoverage).toMatchObject({ k: 0, n: 0, value: null });
    expect(results[5].changeCalls).toBeUndefined();
  });

  it("counts the conversations read with the preset, apart from the cautious reading", () => {
    expect(results[0].readWithPreset).toBe(true);
    expect(results[1].readWithPreset).toBe(false);
    expect(report.metrics.independent.presetShare).toMatchObject({ k: 1, n: 2 });
    const odd = runCase(makeCase("dev-odd", "dev", [turn("user", "hi"), call("o-a", "mystery_tool", {}), answer("o-a", "ok"), turn("assistant", "done")], "needs_review"), analyzeRecord);
    expect(odd.readWithPreset).toBe(false);
    expect(report.metrics.constructed.presetShare).toMatchObject({ n: 0, value: null });
  });

  it("is a line in the dev and test sections, and in no other", () => {
    expect(md.match(/Change-tool calls the policy maps/g)).toHaveLength(2);
    expect(md.match(/weighted toward conversations with a change-tool call/g)).toHaveLength(1);
    expect(md).toContain("Change-tool calls the policy maps | 50% (1 of 2)");
  });
});
