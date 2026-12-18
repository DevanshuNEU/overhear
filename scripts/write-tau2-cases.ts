// npm run cases:tau2 -- --labels <final labels .jsonl>
//
// Turns the final, locked tau2 labels into eval cases: dev cases to eval/engine/cases/ext-tau2-<id>.json, test cases to
// eval/engine/test-cases/ext-tau2-<id>.json. It refuses unless eval/external/tau2/labels.sha256 holds the SHA-256 of the
// labels file. Every case is validated before any file is written, and it only creates files: nothing is deleted or
// overwritten. It never runs the engine, so the test split stays unseen (docs/evals.md, "Independent data: tau2-bench").
import fs from "node:fs";
import path from "node:path";
import { writeLabeledCases } from "./tau2/cases";

const REPO_ROOT = path.resolve(__dirname, "..");
const at = process.argv.indexOf("--labels");
try {
  if (at < 0 || process.argv[at + 1] === undefined) throw new Error("Pass the final labels file: npm run cases:tau2 -- --labels <file.jsonl>");
  const labels = path.resolve(process.argv[at + 1]);
  if (!fs.existsSync(labels)) throw new Error(`${labels} does not exist.`);
  const written = writeLabeledCases(REPO_ROOT, labels);
  console.log(`wrote ${written.length} cases:`);
  for (const f of written) console.log(`  ${f}`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
