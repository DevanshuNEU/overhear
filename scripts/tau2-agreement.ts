// npm run labels:agreement [-- --pass1 .context/pass1/labels-pass1.jsonl] [-- --pass2 .context/pass2/labels.csv] [-- --out .context/adjudication/list.md]
//
// Compares the model pass and the human pass of the tau2 labels: for the conversations both labeled, percent agreement and
// Cohen's kappa on the verdict, the same for each contract both labeled, and the verdict confusion matrix. It writes every
// disagreement to the adjudication list. It reads only the two label files: no engine output, no tau2 reward, no pool.
// Both files are checked strictly and a bad row stops the run with its row number (docs/labeling.md has the rules).
import fs from "node:fs";
import path from "node:path";
import { compare, readHumanLabels, readModelLabels, renderDisagreements, renderSummary } from "./tau2/agreement";
import { insideRoot } from "./tau2/read";

const REPO_ROOT = path.resolve(__dirname, "..");
const arg = (name: string, fallback: string): string => {
  const at = process.argv.indexOf(name);
  return at >= 0 && process.argv[at + 1] !== undefined ? process.argv[at + 1] : fallback;
};

try {
  const pass1 = path.resolve(REPO_ROOT, arg("--pass1", ".context/pass1/labels-pass1.jsonl"));
  const pass2 = path.resolve(REPO_ROOT, arg("--pass2", ".context/pass2/labels.csv"));
  const out = insideRoot(REPO_ROOT, arg("--out", ".context/adjudication/list.md"), ".context");
  for (const f of [pass1, pass2]) if (!fs.existsSync(f)) throw new Error(`${path.relative(REPO_ROOT, f)} does not exist.`);
  const one = readModelLabels(fs.readFileSync(pass1, "utf8"));
  const { labels: two, skipped } = readHumanLabels(fs.readFileSync(pass2, "utf8"));
  console.log(`pass 2: ${two.length} rows labeled, ${skipped} rows skipped (not labeled yet)`);
  const missing = two.filter((l) => !one.some((o) => o.id === l.id)).map((l) => l.id);
  if (missing.length > 0) console.warn(`${missing.length} pass 2 ids are not in pass 1 and are skipped: ${missing.join(", ")}`);
  const result = compare(one, two);
  console.log(renderSummary(result));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, renderDisagreements(result));
  console.log(`\nwrote ${path.relative(REPO_ROOT, out)}`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
