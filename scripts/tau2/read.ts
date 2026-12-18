// The reading half of the tau2 importer: checking a file against its pinned hash, and turning one published simulation
// into the facts the sampler needs. No sampling here and no writing.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { TAU2_PRESETS } from "@/engine/policy";
import { TAU2_DIR, TAU2_COMMIT, TAU2_LICENSE, TAU2_REPO, type Tau2File } from "./sources";
import type { Candidate } from "./sample";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

export const sha256 = (bytes: Buffer | string): string => crypto.createHash("sha256").update(bytes).digest("hex");

/** The bytes of a pinned file. Throws, naming the file, when it is missing or its SHA-256 is not the pinned one. */
export function readVerified(dir: string, f: Tau2File): Buffer {
  const where = path.join(dir, f.file);
  if (!fs.existsSync(where)) throw new Error(`${f.file} is not in ${dir}. Download it from the pinned commit (docs/evals.md, "Independent data: tau2-bench").`);
  const bytes = fs.readFileSync(where);
  const got = sha256(bytes);
  if (got !== f.sha256) throw new Error(`${f.file} does not match its pinned SHA-256.\n  pinned ${f.sha256}\n  found  ${got}\nDownload it again from commit ${TAU2_COMMIT}.`);
  return bytes;
}

/** The simulations of a results file, or a plain error when it is not one. */
export function simulationsOf(file: string, parsed: unknown): Rec[] {
  if (!isRec(parsed) || !Array.isArray(parsed.simulations)) throw new Error(`${file} has no simulations list.`);
  return parsed.simulations.map((s, i) => {
    if (!isRec(s) || typeof s.id !== "string" || s.id === "" || !Array.isArray(s.messages) || !isRec(s.reward_info)) throw new Error(`${file}: simulation ${i} is not a tau2 simulation.`);
    return s;
  });
}

/**
 * Whether a simulation has a change-tool call the domain's preset maps to a change kind, or a tool result tau2 marked as
 * an error. These are the conversations the engine can say the most about, so the sampler draws them more readily.
 */
export function isInteresting(sim: Rec, domain: "airline" | "retail"): boolean {
  const tools = TAU2_PRESETS[domain].tools;
  return (sim.messages as unknown[]).some((m) => {
    if (!isRec(m)) return false;
    if (m.role === "tool" && m.error === true) return true;
    return Array.isArray(m.tool_calls) && m.tool_calls.some((c) => isRec(c) && typeof c.name === "string" && Object.hasOwn(tools, c.name) && tools[c.name].role === "change" && tools[c.name].kind !== undefined);
  });
}

/** The sampler's facts about one simulation. */
export function candidateOf(sim: Rec, f: Tau2File): Candidate {
  const reward = (sim.reward_info as Rec).reward;
  return {
    simId: sim.id as string,
    domain: f.domain,
    model: f.model,
    taskId: String(sim.task_id),
    trial: typeof sim.trial === "number" ? sim.trial : 0,
    reward: typeof reward === "number" && reward >= 1 ? 1 : 0,
    interesting: isInteresting(sim, f.domain),
  };
}

/** What a pool record or a case says about where a conversation came from. */
export function provenanceOf(f: Tau2File, simId: string, split: "dev" | "test") {
  return { repo: TAU2_REPO, commit: TAU2_COMMIT, file: `${TAU2_DIR}/${f.file}`, simulationId: simId, license: TAU2_LICENSE, domain: f.domain, split };
}

/**
 * JSON text with every em and en dash written as its \u escape. The value read back is the same, so a published
 * simulation is still exactly as published, and the repo holds no dash character (its rule for everything it commits).
 * The characters are escaped here, not written, so this file holds none either.
 */
export function escapeDashes(json: string): string {
  return json.replace(/\u2014/g, "\\u2014").replace(/\u2013/g, "\\u2013");
}
