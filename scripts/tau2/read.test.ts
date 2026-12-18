// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SAMPLING_CHANGE_TOOLS, TAU2_FILES, TAU2_COMMIT } from "./sources";
import { candidateOf, clearFiles, escapeDashes, insideRoot, isInteresting, provenanceOf, readVerified, sha256, simulationsOf } from "./read";

type Rec = Record<string, unknown>;
const call = (name: string): Rec => ({ role: "assistant", content: null, tool_calls: [{ id: "c", name, arguments: {}, requestor: "assistant" }] });
const sim = (messages: Rec[], reward = 1): Rec => ({ id: "s1", task_id: "9", trial: 2, reward_info: { reward }, messages });

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("readVerified", () => {
  const file = { ...TAU2_FILES[0], file: "x.json", sha256: sha256("hello") };
  const tmp = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "tau2-test-"));
    dirs.push(d);
    return d;
  };

  it("returns the bytes of a file whose SHA-256 is the pinned one", () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, "x.json"), "hello");
    expect(readVerified(d, file).toString()).toBe("hello");
  });

  it("refuses a file with other bytes, naming both hashes", () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, "x.json"), "hellO");
    expect(() => readVerified(d, file)).toThrow(/does not match its pinned SHA-256[\s\S]*pinned [0-9a-f]{64}[\s\S]*found {2}[0-9a-f]{64}/);
  });

  it("says where to get a missing file", () => {
    expect(() => readVerified(tmp(), file)).toThrow(/x\.json is not in/);
  });
});

describe("the pinned files", () => {
  it("are the four models' airline and retail runs, each pinned by a SHA-256", () => {
    expect(TAU2_FILES).toHaveLength(8);
    expect(new Set(TAU2_FILES.map((f) => f.file)).size).toBe(8);
    for (const f of TAU2_FILES) {
      expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(f.file).toContain(`_${f.domain}_`);
      expect(f.file.startsWith(f.model)).toBe(true);
    }
    expect(TAU2_COMMIT).toBe("baea2cf780a4318cbd0385ce2dbd345b658968b0");
  });
});

describe("simulationsOf", () => {
  it("returns the simulations, and refuses what is not a results file", () => {
    expect(simulationsOf("f", { simulations: [sim([])] })).toHaveLength(1);
    expect(() => simulationsOf("f", { tasks: [] })).toThrow(/no simulations list/);
    expect(() => simulationsOf("f", { simulations: [{ id: "a" }] })).toThrow(/simulation 0 is not a tau2 simulation/);
  });
});

describe("isInteresting", () => {
  it("is true for a call to a frozen sampling change tool, and false for any other change, a lookup or a transfer", () => {
    expect(isInteresting(sim([call("cancel_pending_order")]), "retail")).toBe(true);
    expect(isInteresting(sim([call("cancel_reservation")]), "airline")).toBe(true);
    expect(isInteresting(sim([call("exchange_delivered_order_items")]), "retail")).toBe(false);
    expect(isInteresting(sim([call("get_order_details")]), "retail")).toBe(false);
    expect(isInteresting(sim([call("transfer_to_human_agents")]), "retail")).toBe(false);
  });

  it("is true for a tool result tau2 marked as an error", () => {
    expect(isInteresting(sim([{ role: "tool", id: "c", content: "Error: x", error: true }]), "retail")).toBe(true);
    expect(isInteresting(sim([{ role: "tool", id: "c", content: "ok", error: false }]), "retail")).toBe(false);
  });

  it("reads the frozen sampling list, not the presets: a tool mapped later does not make a conversation interesting", () => {
    expect(SAMPLING_CHANGE_TOOLS).toEqual({
      airline: ["book_reservation", "cancel_reservation", "update_reservation_flights"],
      retail: ["cancel_pending_order"],
    });
    expect(isInteresting(sim([call("update_reservation_baggages")]), "airline")).toBe(false);
    expect(isInteresting(sim([call("modify_pending_order_items")]), "retail")).toBe(false);
  });
});

describe("candidateOf", () => {
  it("reads the facts the sampler needs, with reward as 0 or 1", () => {
    const f = TAU2_FILES[0];
    expect(candidateOf(sim([call("cancel_reservation")], 1), f)).toEqual({ simId: "s1", domain: "airline", model: f.model, taskId: "9", trial: 2, reward: 1, interesting: true });
    expect(candidateOf(sim([], 0.5), f).reward).toBe(0);
    expect(candidateOf({ ...sim([]), task_id: 9 }, f).taskId).toBe("9");
  });
});

describe("provenanceOf", () => {
  it("names the repo, commit, file path in the repo, simulation, licence and split", () => {
    expect(provenanceOf(TAU2_FILES[1], "s1", "test")).toEqual({
      repo: "sierra-research/tau2-bench",
      commit: TAU2_COMMIT,
      file: `data/tau2/results/final/${TAU2_FILES[1].file}`,
      simulationId: "s1",
      license: "MIT (Copyright (c) 2025 Sierra Research)",
      domain: "retail",
      split: "test",
    });
  });
});

describe("escapeDashes", () => {
  it("writes em and en dashes as escapes that read back as the same text, and touches nothing else", () => {
    const value = { text: "a \u2014 b, 9\u201310 - c" };
    const out = escapeDashes(JSON.stringify(value));
    expect(out).not.toMatch(/[\u2013\u2014]/);
    expect(out).toContain("\\u2014");
    expect(JSON.parse(out)).toEqual(value);
    expect(escapeDashes('{"a": "x - y"}')).toBe('{"a": "x - y"}');
  });
});

describe("insideRoot and clearFiles", () => {
  it("accepts a folder inside the root, and refuses the root, a parent, a sibling and an absolute path elsewhere", () => {
    expect(insideRoot("/repo", "eval/external/tau2")).toBe("/repo/eval/external/tau2");
    expect(insideRoot("/repo", ".context/labeling", ".context")).toBe("/repo/.context/labeling");
    for (const bad of [".", "..", "../x", "/", "/Users/someone", "/repo", "eval/../.."]) expect(() => insideRoot("/repo", bad)).toThrow(/inside/);
    expect(() => insideRoot("/repo", "eval/x", ".context")).toThrow(/inside \.context/);
    expect(() => insideRoot("/repo", ".context", ".context")).toThrow();
  });

  it("deletes only the files with the extension directly in the folder", () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "tau2-clear-"));
    dirs.push(d);
    fs.mkdirSync(path.join(d, "sub"));
    fs.writeFileSync(path.join(d, "a.json"), "{}");
    fs.writeFileSync(path.join(d, ".DS_Store"), "x");
    fs.writeFileSync(path.join(d, "sub", "b.json"), "{}");
    clearFiles(d, ".json");
    expect(fs.readdirSync(d).sort()).toEqual([".DS_Store", "sub"]);
    expect(fs.existsSync(path.join(d, "sub", "b.json"))).toBe(true);
    expect(() => clearFiles(path.join(d, "missing"), ".json")).not.toThrow();
  });
});
