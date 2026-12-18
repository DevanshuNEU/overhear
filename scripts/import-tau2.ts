// npm run import:tau2 [-- --dir .context/tau2] [-- --out eval/external/tau2]
//
// Cuts the independent eval pool from the published tau2-bench results files: checks each file against its pinned
// SHA-256, splits the tasks into dev and test, draws a stratified sample from each split (scripts/tau2/sample.ts) and
// writes
//   eval/external/tau2/pool/<split>/<id>.json   one unlabeled conversation: { provenance, simulation }, the simulation
//                                               exactly as published (em and en dashes written as \u escapes,
//                                               which read back as the same text)
//   eval/external/tau2/manifest.json            the commit, every file's hash, the seed, the strata and each task's split
//
// The pool has no labels and no engine output. It is deterministic: the same files and seed give the same bytes.
// The raw files are never committed; download them into .context/tau2/ first (docs/evals.md).
import fs from "node:fs";
import path from "node:path";
import { compactJson } from "@/engine/eval/json";
import { candidateOf, clearFiles, escapeDashes, insideRoot, provenanceOf, readVerified, sha256, simulationsOf } from "./tau2/read";
import { poolId, sample, type Candidate } from "./tau2/sample";
import { FORCE_DEV_TASKS, INTERESTING_WEIGHT, PER_SPLIT, SAMPLE_SEED, TAU2_COMMIT, TAU2_FILES, TAU2_LICENSE, TAU2_REPO } from "./tau2/sources";

const REPO_ROOT = path.resolve(__dirname, "..");
const arg = (name: string, fallback: string): string => {
  const at = process.argv.indexOf(name);
  return at >= 0 && process.argv[at + 1] !== undefined ? process.argv[at + 1] : fallback;
};

try {
  const dir = path.resolve(REPO_ROOT, arg("--dir", ".context/tau2"));
  const out = insideRoot(REPO_ROOT, arg("--out", "eval/external/tau2"));
  const params = { seed: SAMPLE_SEED, perSplit: PER_SPLIT, interestingWeight: INTERESTING_WEIGHT, forceDev: FORCE_DEV_TASKS };

  // Pass one: every simulation's facts. One file is parsed at a time and dropped, so memory stays at one file.
  const candidates: Candidate[] = [];
  for (const f of TAU2_FILES) {
    const sims = simulationsOf(f.file, JSON.parse(readVerified(dir, f).toString("utf8")));
    for (const sim of sims) candidates.push(candidateOf(sim, f));
    console.log(`read ${f.file}: ${sims.length} simulations`);
  }
  const ids = new Map<string, string>();
  for (const c of candidates) {
    const id = poolId(c);
    if (ids.has(id) && ids.get(id) !== c.simId) throw new Error(`two simulations would be stored as ${id}`);
    ids.set(id, c.simId);
  }
  const drawn = sample(candidates, params);
  const bySim = new Map(drawn.selected.map((c) => [c.simId, c]));

  // Pass two: write the chosen simulations, exactly as published, with where they came from.
  // Only the .json files this script writes are removed, in the two split folders, never a folder or anything else.
  for (const split of ["dev", "test"]) clearFiles(path.join(out, "pool", split), ".json");
  const hashes = new Map<string, string>();
  let written = 0;
  for (const f of TAU2_FILES) {
    for (const sim of simulationsOf(f.file, JSON.parse(readVerified(dir, f).toString("utf8")))) {
      const pick = bySim.get(sim.id as string);
      if (pick === undefined || pick.model !== f.model || pick.domain !== f.domain) continue;
      const where = path.join(out, "pool", pick.split);
      fs.mkdirSync(where, { recursive: true });
      const text = escapeDashes(compactJson({ provenance: provenanceOf(f, pick.simId, pick.split), simulation: sim }));
      fs.writeFileSync(path.join(where, `${poolId(pick)}.json`), text);
      hashes.set(pick.simId, sha256(text));
      written += 1;
    }
  }
  if (written !== drawn.selected.length) throw new Error(`wrote ${written} of ${drawn.selected.length} chosen simulations`);

  const manifest = {
    source: { repo: TAU2_REPO, commit: TAU2_COMMIT, license: TAU2_LICENSE, files: TAU2_FILES.map((f) => ({ file: f.file, domain: f.domain, model: f.model, sha256: f.sha256 })) },
    sample: { seed: params.seed, perSplit: params.perSplit, interestingWeight: params.interestingWeight, forcedDevTasks: [...params.forceDev], population: candidates.length },
    tasks: drawn.tasks,
    strata: drawn.strata,
    pool: drawn.selected.map((c) => ({ id: poolId(c), split: c.split, domain: c.domain, taskId: c.taskId, simulationId: c.simId, model: c.model, sha256: hashes.get(c.simId) })),
  };
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "manifest.json"), compactJson(manifest));
  const count = (s: string) => drawn.selected.filter((c) => c.split === s).length;
  console.log(`wrote ${written} conversations (dev ${count("dev")}, test ${count("test")}) and manifest.json to ${path.relative(REPO_ROOT, out)}`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
