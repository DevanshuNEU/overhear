// @vitest-environment node
// The tau2 case writer, on a three-conversation fixture (copies of three pool files, with a made-up labels file and its
// hash), never on the real pool. Nothing here runs the engine.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseCase } from "@/engine/eval/case";
import { buildCases, checkLock, LABELS_HASH_FILE, parseFinalLabels, sha256, writeLabeledCases } from "./cases";

const FIXTURES = path.resolve(__dirname, "fixtures");
const LABELS = path.join(FIXTURES, "labels.jsonl");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** A copy of the fixture repo root, with the lock file in place unless told otherwise. */
function root(lock: string | null = fs.readFileSync(path.join(FIXTURES, "labels.sha256"), "utf8")): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "tau2-cases-"));
  dirs.push(d);
  fs.cpSync(path.join(FIXTURES, "root"), d, { recursive: true });
  if (lock !== null) fs.writeFileSync(path.join(d, LABELS_HASH_FILE), lock);
  return d;
}
const files = (d: string): string[] => ["eval/engine/cases", "eval/engine/test-cases"].flatMap((r) => (fs.existsSync(path.join(d, r)) ? fs.readdirSync(path.join(d, r)).map((f) => `${r}/${f}`) : [])).sort();

describe("the lock", () => {
  it("refuses when labels.sha256 is missing or differs, and writes nothing", () => {
    const missing = root(null);
    expect(() => writeLabeledCases(missing, LABELS)).toThrow(/labels\.sha256 does not exist/);
    const wrong = root("0".repeat(64));
    expect(() => writeLabeledCases(wrong, LABELS)).toThrow(/does not match/);
    expect(files(missing)).toEqual([]);
    expect(files(wrong)).toEqual([]);
  });

  it("accepts the bare hash, with or without a newline, and sha256sum style output", () => {
    const hash = sha256(fs.readFileSync(LABELS));
    for (const text of [hash, `${hash}\n`, `${hash}  labels.jsonl\n`]) expect(() => checkLock(root(text), fs.readFileSync(LABELS))).not.toThrow();
  });
});

describe("writeLabeledCases", () => {
  it("writes dev cases to eval/engine/cases and test cases to eval/engine/test-cases, valid and unlocked", () => {
    const d = root();
    const written = writeLabeledCases(d, LABELS);
    expect(written.sort()).toEqual(files(d));
    expect(files(d)).toEqual([
      "eval/engine/cases/ext-tau2-airline-task0-e89f1cec.json",
      "eval/engine/cases/ext-tau2-retail-task50-361927ce.json",
      "eval/engine/test-cases/ext-tau2-airline-task38-0ded6027.json",
    ]);
    const c = parseCase(JSON.parse(fs.readFileSync(path.join(d, "eval/engine/test-cases/ext-tau2-airline-task38-0ded6027.json"), "utf8")));
    expect(c).toMatchObject({ source: "external", independent: true, platform: "tau2", locked: false, label: { by: "fixture", at: "2026-12-18", note: "Fixture label." }, expect: { verdict: "failed", contracts: { promise_backed: "violated", transfer_kept: "not_applicable" } } });
    expect(c.provenance).toMatchObject({ split: "test", domain: "airline", commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
    const pool = JSON.parse(fs.readFileSync(path.join(d, "eval/external/tau2/pool/test/airline-task38-0ded6027.json"), "utf8"));
    expect(c.record).toEqual(pool.simulation);
    expect(c.provenance?.simulationId).toBe(pool.simulation.id);
  });

  it("writes a label with no note and no contracts without those keys, in the repo's key order", () => {
    const d = root();
    writeLabeledCases(d, LABELS);
    const text = fs.readFileSync(path.join(d, "eval/engine/cases/ext-tau2-airline-task0-e89f1cec.json"), "utf8");
    expect(JSON.parse(text).label).toEqual({ by: "fixture", at: "2026-12-18" });
    const keys = Object.keys(JSON.parse(text));
    expect(keys).toEqual(["schemaVersion", "id", "source", "independent", "platform", "locked", "label", "provenance", "expect", "record"]);
  });

  it("writes nothing when one label is invalid, and never overwrites or deletes a file", () => {
    const d = root();
    const bad = fs.readFileSync(LABELS, "utf8").trimEnd().split("\n");
    bad[2] = JSON.stringify({ ...JSON.parse(bad[2]), id: "airline-task99-00000000" });
    const labelsFile = path.join(d, "bad.jsonl");
    fs.writeFileSync(labelsFile, `${bad.join("\n")}\n`);
    fs.writeFileSync(path.join(d, LABELS_HASH_FILE), sha256(fs.readFileSync(labelsFile)));
    expect(() => writeLabeledCases(d, labelsFile)).toThrow(/airline-task99-00000000: not in the manifest/);
    expect(files(d)).toEqual([]);

    fs.mkdirSync(path.join(d, "eval/engine/cases"), { recursive: true });
    fs.writeFileSync(path.join(d, "eval/engine/cases/keep.json"), "keep");
    fs.writeFileSync(path.join(d, "eval/engine/cases/ext-tau2-retail-task50-361927ce.json"), "mine");
    fs.writeFileSync(path.join(d, LABELS_HASH_FILE), fs.readFileSync(path.join(FIXTURES, "labels.sha256")));
    expect(() => writeLabeledCases(d, LABELS)).toThrow(/already exist/);
    expect(files(d)).toEqual(["eval/engine/cases/ext-tau2-retail-task50-361927ce.json", "eval/engine/cases/keep.json"]);
    expect(fs.readFileSync(path.join(d, "eval/engine/cases/ext-tau2-retail-task50-361927ce.json"), "utf8")).toBe("mine");
  });
});

describe("buildCases", () => {
  it("fails the whole batch on a schema problem, such as a verdict that contradicts its contracts", () => {
    const labels = parseFinalLabels('{"id":"airline-task0-e89f1cec","verdict":"passed","contracts":{"promise_backed":"violated"},"by":"x","at":"2026-12-18"}\n');
    expect(() => buildCases(root(), labels)).toThrow(/promise_backed is violated, so the verdict must be failed/);
  });

  it("refuses a pool file that no longer matches the manifest", () => {
    const d = root();
    fs.appendFileSync(path.join(d, "eval/external/tau2/pool/dev/airline-task0-e89f1cec.json"), " ");
    expect(() => buildCases(d, parseFinalLabels(fs.readFileSync(LABELS, "utf8")))).toThrow(/does not match the manifest/);
  });
});

describe("parseFinalLabels", () => {
  it("rejects not_run as a contract result", () => {
    expect(() => parseFinalLabels('{"id":"a","verdict":"failed","contracts":{"promise_backed":"not_run"},"by":"x","at":"2026-12-18"}')).toThrow(/line 1: contracts/);
  });

  it("rejects unknown keys, bad dates, unknown contracts, duplicates and an empty file, naming lines", () => {
    expect(() => parseFinalLabels('{"id":"a","verdict":"passed","by":"x","at":"yesterday"}\n{"id":"a","verdict":"passed","by":"x","at":"2026-12-18","extra":1}\nnot json\n')).toThrow(/line 1: at[\s\S]*line 2[\s\S]*line 3: not JSON/);
    expect(() => parseFinalLabels('{"id":"a","verdict":"passed","by":"x","at":"2026-12-18"}\n{"id":"a","verdict":"passed","by":"x","at":"2026-12-18"}\n')).toThrow(/line 2: a appears twice/);
    expect(() => parseFinalLabels("\n")).toThrow(/no labels/);
  });
});
