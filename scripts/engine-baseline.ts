// npm run eval:baseline: the full report the engine gives for every case in eval/engine/cases/, kept in
// eval/engine/baseline/<case>.json so a change can prove today's reports are byte-identical.
//
// Without --write it compares a fresh run with the files and exits 1 on any difference, naming the case and the
// first differing JSON path. It never writes then. Files are only created or changed with --write, so the baseline
// changes on purpose. --write also removes files of cases that no longer exist.
import fs from "node:fs";
import path from "node:path";
import { BASELINE_DIR, baselineIds, baselinePath, baselineText, firstDifference } from "./engine-evals/baseline";
import { REPO_ROOT, loadCases } from "./engine-evals/io";

try {
  const write = process.argv.includes("--write");
  const cases = loadCases();

  if (write) {
    fs.mkdirSync(path.join(REPO_ROOT, BASELINE_DIR), { recursive: true });
    const keep = new Set(cases.map((c) => c.id));
    const dir = path.join(REPO_ROOT, BASELINE_DIR);
    for (const f of fs.readdirSync(dir)) {
      if (f.endsWith(".json") && !keep.has(f.slice(0, -".json".length))) fs.rmSync(path.join(dir, f));
    }
    let changed = 0;
    for (const c of cases) {
      const text = baselineText(c);
      const file = baselinePath(c.id);
      if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== text) changed++;
      fs.writeFileSync(file, text);
    }
    console.log(`wrote ${cases.length} baseline files to ${BASELINE_DIR} (${changed} new or changed)`);
  } else {
    const problems: string[] = [];
    const extra = new Set(baselineIds());
    for (const c of cases) {
      const file = baselinePath(c.id);
      if (!fs.existsSync(file)) {
        problems.push(`${c.id}: no baseline file`);
        continue;
      }
      extra.delete(c.id);
      const text = baselineText(c);
      const have = fs.readFileSync(file, "utf8");
      if (have === text) continue;
      const where = firstDifference(JSON.parse(have), JSON.parse(text));
      problems.push(`${c.id}: differs at ${where ?? "formatting only (the values are equal)"}`);
    }
    for (const id of extra) problems.push(`${id}: baseline file with no case`);
    if (problems.length > 0) {
      console.error(`engine baseline: ${problems.length} problem(s)\n${problems.join("\n")}`);
      console.error("If the change is on purpose, run npm run eval:baseline -- --write and say why in the PR.");
      process.exit(1);
    }
    console.log(`engine baseline: ${cases.length} cases match ${BASELINE_DIR}`);
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
