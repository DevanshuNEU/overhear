// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Analyze } from "@/engine/types";
import { checkReveal, fingerprint, freshReport, inputFiles, loadCases, loadTestCases, logReveal } from "./io";

let root: string;
const write = (rel: string, body: string) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), body);
};
const caseJson = (id: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({
    schemaVersion: 1,
    id,
    source: "real",
    independent: false,
    platform: "retell",
    locked: true,
    label: { by: "test", at: "2026-11-06" },
    expect: { verdict: "passed" },
    record: { call_id: id },
    ...over,
  });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "engine-evals-"));
  write("eval/engine/cases/b-case.json", caseJson("b-case"));
  write("eval/engine/cases/a-case.json", caseJson("a-case"));
  write("src/engine/types.ts", "export {};\n");
  write("src/engine/contracts/x.ts", "export const x = 1;\n");
  write("src/engine/presets/p.json", "{}\n");
  write("src/engine/x.test.ts", "test\n");
  write("src/engine/testing/build.ts", "helper\n");
  write("src/engine/fixtures/retell/docs.json", "{}\n");
  write("src/report/schema.ts", "schema\n");
  write("src/report/labels.ts", "labels\n");
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("loadCases", () => {
  it("reads every case file in name order", () => {
    expect(loadCases(root).map((c) => c.id)).toEqual(["a-case", "b-case"]);
  });

  it("ignores files that are not JSON", () => {
    write("eval/engine/cases/README.txt", "notes");
    expect(loadCases(root)).toHaveLength(2);
  });

  it("names the file when a case is invalid", () => {
    write("eval/engine/cases/c-case.json", caseJson("c-case", { locked: "yes" }));
    expect(() => loadCases(root)).toThrow(/eval\/engine\/cases\/c-case\.json is not a valid eval case[\s\S]*locked/);
  });

  it("names the file when it is not JSON", () => {
    write("eval/engine/cases/c-case.json", "{ nope");
    expect(() => loadCases(root)).toThrow(/eval\/engine\/cases\/c-case\.json is not JSON/);
  });

  it("requires the file name to be the case id", () => {
    write("eval/engine/cases/other-name.json", caseJson("c-case"));
    expect(() => loadCases(root)).toThrow(/other-name\.json holds case c-case; name it c-case\.json/);
  });

  it("refuses a mutation whose parent is missing", () => {
    write("eval/engine/cases/m-case.json", caseJson("m-case", { source: "mutation", derivedFrom: "gone" }));
    expect(() => loadCases(root)).toThrow(/m-case is derived from gone, which is not a case/);
  });
});

describe("inputFiles and fingerprint", () => {
  it("cover the cases, the engine's sources and the report schema, and leave out tests, testing/ and fixtures/", () => {
    expect(inputFiles(root)).toEqual([
      "eval/engine/cases/a-case.json",
      "eval/engine/cases/b-case.json",
      "src/engine/contracts/x.ts",
      "src/engine/presets/p.json",
      "src/engine/types.ts",
      "src/report/schema.ts",
    ]);
  });

  it("is stable for the same files", () => {
    expect(fingerprint(root)).toBe(fingerprint(root));
    expect(fingerprint(root)).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([
    ["a case changes", "eval/engine/cases/a-case.json", caseJson("a-case", { locked: false })],
    ["a case is added", "eval/engine/cases/c-case.json", caseJson("c-case")],
    ["an engine source changes", "src/engine/contracts/x.ts", "export const x = 2;\n"],
    ["the report schema changes", "src/report/schema.ts", "schema v2\n"],
  ])("changes when %s", (_what, rel, body) => {
    const before = fingerprint(root);
    write(rel, body);
    expect(fingerprint(root)).not.toBe(before);
  });

  it.each([
    ["a test changes", "src/engine/x.test.ts"],
    ["a testing/ helper changes", "src/engine/testing/build.ts"],
    ["a test fixture changes", "src/engine/fixtures/retell/docs.json"],
    ["the labels change", "src/report/labels.ts"],
  ])("stays the same when %s", (_what, rel) => {
    const before = fingerprint(root);
    write(rel, "changed\n");
    expect(fingerprint(root)).toBe(before);
  });

  it("ignores Windows line endings", () => {
    const before = fingerprint(root);
    write("src/engine/types.ts", "export {};\r\n");
    expect(fingerprint(root)).toBe(before);
  });
});

const tau2Case = (id: string, split: "dev" | "test") =>
  caseJson(id, {
    source: "external",
    independent: true,
    platform: "tau2",
    locked: false,
    provenance: { repo: "sierra-research/tau2-bench", commit: "baea2cf780a4318cbd0385ce2dbd345b658968b0", file: "f.json", simulationId: id, license: "MIT", domain: "retail", split },
    record: { id, task_id: "1", messages: [] },
  });

describe("the locked test split's cases", () => {
  beforeEach(() => {
    write("eval/engine/cases/dev-one.json", tau2Case("dev-one", "dev"));
    write("eval/engine/test-cases/test-one.json", tau2Case("test-one", "test"));
  });

  it("are read by loadTestCases only: loadCases never returns one, so no per-case tool sees it", () => {
    expect(loadCases(root).map((c) => c.id)).toEqual(["a-case", "b-case", "dev-one"]);
    expect(loadTestCases(root).map((c) => c.id)).toEqual(["test-one"]);
  });

  it("must sit in the test folder: a test-split case among the others, or a dev case among the tests, is refused", () => {
    write("eval/engine/cases/test-two.json", tau2Case("test-two", "test"));
    expect(() => loadCases(root)).toThrow(/test-two\.json is a test-split case; move it to eval\/engine\/test-cases/);
    fs.rmSync(path.join(root, "eval/engine/cases/test-two.json"));
    write("eval/engine/test-cases/dev-two.json", tau2Case("dev-two", "dev"));
    expect(() => loadTestCases(root)).toThrow(/not a test-split case/);
  });

  it("still have to fit with the others: an id used twice is refused", () => {
    write("eval/engine/test-cases/a-case.json", tau2Case("a-case", "test"));
    expect(() => loadCases(root)).toThrow(/two cases have the id a-case/);
  });

  it("change the fingerprint, so a report is stale when a test label changes", () => {
    const before = fingerprint(root);
    write("eval/engine/test-cases/test-one.json", tau2Case("test-one", "test").replace("passed", "failed"));
    expect(fingerprint(root)).not.toBe(before);
    expect(inputFiles(root)).toContain("eval/engine/test-cases/test-one.json");
  });

  it("are not run by the engine unless revealed", () => {
    const seen: unknown[] = [];
    const spy: Analyze = (raw) => {
      seen.push((raw as { id?: string; call_id?: string }).id ?? (raw as { call_id?: string }).call_id);
      return { kind: "error", callId: null, message: "x" };
    };
    const locked = freshReport(spy, "spy", root);
    expect(seen).not.toContain("test-one");
    expect(locked.report.metrics.independentTest).toEqual({ locked: true, n: 1 });
    expect(locked.report.inputs.cases).toBe(4);
    seen.length = 0;
    const revealed = freshReport(spy, "spy", root, true);
    expect(seen).toContain("test-one");
    expect(revealed.report.metrics.independentTest).toMatchObject({ locked: false, n: 1 });
    expect(revealed.json).not.toContain('"id": "test-one"');
  });
});

describe("the reveal gate", () => {
  it("needs the recorded labels hash and a reason", () => {
    expect(() => checkReveal(root, "milestone")).toThrow(/labels\.sha256 does not exist/);
    write("eval/external/tau2/labels.sha256", "abc  labels.json\n");
    expect(() => checkReveal(root, undefined)).toThrow(/without a reason/);
    expect(() => checkReveal(root, "  ")).toThrow(/without a reason/);
    expect(() => checkReveal(root, "milestone")).not.toThrow();
  });

  it("logs each reveal on one line: date, engine fingerprint and reason", () => {
    logReveal(root, "0123456789abcdef", "first milestone", new Date("2026-12-20T10:00:00Z"));
    logReveal(root, "fedcba9876543210", "after\nfix", new Date("2026-12-21T10:00:00Z"));
    expect(fs.readFileSync(path.join(root, "eval/test-reveals.log"), "utf8")).toBe("2026-12-20 engine 0123456789ab first milestone\n2026-12-21 engine fedcba987654 after fix\n");
  });
});
