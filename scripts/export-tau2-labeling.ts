// npm run export:labeling [-- --pool eval/external/tau2/pool] [-- --out .context/labeling]
//
// Writes each pool conversation as a Markdown file for the people (and the labeling model) who label it:
// <out>/<split>/<id>.md. The text is scripts/tau2/render.ts. It holds the conversation and nothing else: no engine output
// and no tau2 answer key. tau2's own checks go to <out>/adjudication/<id>.md, which labelers do not open. The output goes
// under .context/, which is not committed, and --out must be a folder inside it.
import fs from "node:fs";
import path from "node:path";
import { clearFiles, insideRoot } from "./tau2/read";
import { renderAdjudication, renderForLabeling } from "./tau2/render";

const REPO_ROOT = path.resolve(__dirname, "..");
const arg = (name: string, fallback: string): string => {
  const at = process.argv.indexOf(name);
  return at >= 0 && process.argv[at + 1] !== undefined ? process.argv[at + 1] : fallback;
};

try {
  const pool = path.resolve(REPO_ROOT, arg("--pool", "eval/external/tau2/pool"));
  const out = insideRoot(REPO_ROOT, arg("--out", ".context/labeling"), ".context");
  const record = (split: string, file: string) => JSON.parse(fs.readFileSync(path.join(pool, split, file), "utf8")) as Parameters<typeof renderForLabeling>[1];
  // Only the .md files this script writes are removed, never a folder or any other file.
  fs.mkdirSync(path.join(out, "adjudication"), { recursive: true });
  clearFiles(path.join(out, "adjudication"), ".md");
  let n = 0;
  for (const split of ["dev", "test"]) {
    if (!fs.existsSync(path.join(pool, split))) continue;
    fs.mkdirSync(path.join(out, split), { recursive: true });
    clearFiles(path.join(out, split), ".md");
    for (const file of fs.readdirSync(path.join(pool, split)).filter((f) => f.endsWith(".json")).sort()) {
      const id = file.replace(/\.json$/, "");
      const rec = record(split, file);
      fs.writeFileSync(path.join(out, split, `${id}.md`), renderForLabeling(id, rec));
      fs.writeFileSync(path.join(out, "adjudication", `${id}.md`), renderAdjudication(id, rec));
      n += 1;
    }
  }
  console.log(`wrote ${n} conversations to ${path.relative(REPO_ROOT, out)}`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
