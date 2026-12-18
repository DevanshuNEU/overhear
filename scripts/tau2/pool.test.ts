// @vitest-environment node
// The committed pool (eval/external/tau2): what the importer wrote must agree with itself, with the pinned sources and
// with the case schema it will become, and must hold no label and no engine output.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isTau2Simulation } from "@/engine/adapters/tau2";
import { parseCase } from "@/engine/eval/case";
import { poolId } from "./sample";
import { FORCE_DEV_TASKS, PER_SPLIT, SAMPLE_SEED, TAU2_COMMIT, TAU2_FILES } from "./sources";

const ROOT = path.resolve(__dirname, "../../eval/external/tau2");
type Manifest = { source: { commit: string; files: { file: string; sha256: string }[] }; sample: { seed: string; perSplit: number; forcedDevTasks: string[] }; tasks: Record<string, string>; strata: { split: string; selected: number }[]; pool: { id: string; split: string; domain: string; taskId: string; simulationId: string; sha256: string }[] };
type Record_ = { provenance: Record<string, unknown>; simulation: Record<string, unknown> };

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8")) as Manifest;
const read = (split: string, id: string): Record_ => JSON.parse(fs.readFileSync(path.join(ROOT, "pool", split, `${id}.json`), "utf8")) as Record_;

describe("the pool manifest", () => {
  it("pins the commit and every file's SHA-256 to the importer's sources", () => {
    expect(manifest.source.commit).toBe(TAU2_COMMIT);
    expect(manifest.source.files.map((f) => [f.file, f.sha256])).toEqual(TAU2_FILES.map((f) => [f.file, f.sha256]));
  });

  it("records the seed and sizes the importer used", () => {
    expect(manifest.sample.seed).toBe(SAMPLE_SEED);
    expect(manifest.sample.perSplit).toBe(PER_SPLIT);
    expect(manifest.sample.forcedDevTasks).toEqual([...FORCE_DEV_TASKS]);
  });

  it("holds about 100 conversations in each split, and its strata add up to them", () => {
    for (const split of ["dev", "test"]) {
      expect(manifest.pool.filter((p) => p.split === split)).toHaveLength(PER_SPLIT);
      expect(manifest.strata.filter((s) => s.split === split).reduce((n, s) => n + s.selected, 0)).toBe(PER_SPLIT);
    }
  });

  it("is task-disjoint: every conversation sits in the split its task was assigned", () => {
    for (const p of manifest.pool) expect(manifest.tasks[`${p.domain}:${p.taskId}`]).toBe(p.split);
  });

  it("keeps the conversations the adapter tests use out of the test split", () => {
    for (const task of FORCE_DEV_TASKS) expect(manifest.tasks[task]).toBe("dev");
  });
});

describe("the pool files", () => {
  const files = (split: string) => fs.readdirSync(path.join(ROOT, "pool", split)).sort();

  it("are exactly the manifest's conversations, each named by its id", () => {
    for (const split of ["dev", "test"]) {
      expect(files(split)).toEqual(manifest.pool.filter((p) => p.split === split).map((p) => `${p.id}.json`).sort());
    }
  });

  it("are one simulation each, with provenance that the case schema accepts", () => {
    for (const p of manifest.pool) {
      const rec = read(p.split, p.id);
      expect(Object.keys(rec)).toEqual(["provenance", "simulation"]);
      expect(isTau2Simulation(rec.simulation)).toBe(true);
      expect(rec.simulation.id).toBe(p.simulationId);
      expect(poolId({ domain: p.domain, taskId: p.taskId, simId: p.simulationId })).toBe(p.id);
      const asCase = { schemaVersion: 1, id: p.id, source: "external", independent: true, platform: "tau2", locked: false, label: { by: "test", at: "2026-12-17" }, provenance: rec.provenance, expect: { verdict: "passed" }, record: rec.simulation };
      expect(() => parseCase(asCase, p.id)).not.toThrow();
    }
  });

  it("are the bytes the manifest hashed: one SHA-256 per file", () => {
    for (const p of manifest.pool) {
      const bytes = fs.readFileSync(path.join(ROOT, "pool", p.split, `${p.id}.json`));
      expect(crypto.createHash("sha256").update(bytes).digest("hex"), p.id).toBe(p.sha256);
    }
  });

  it("ship with the upstream MIT notice, verbatim from the pinned commit", () => {
    const text = fs.readFileSync(path.join(ROOT, "LICENSE"), "utf8");
    expect(text).toMatch(/^MIT License\n\nCopyright \(c\) 2025 Sierra Research\n/);
    expect(crypto.createHash("sha256").update(text).digest("hex")).toBe("e67c5aa0074dfcaefd3c3a1aedb94cb539234aecd15d5a972574e3200e6252fe");
  });

  it("hold no label and no engine output", () => {
    for (const p of manifest.pool) {
      const rec = read(p.split, p.id);
      expect(Object.keys(rec.simulation)).not.toContain("expect");
      expect(JSON.stringify(rec.provenance)).not.toMatch(/verdict|label|expect/i);
    }
  });
});
